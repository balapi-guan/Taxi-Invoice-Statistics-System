const DATE_PATTERNS = [
  /(?<year>20\d{2})\s*[\-\/.年]\s*(?<month>\d{1,2})\s*[\-\/.月]\s*(?<day>\d{1,2})\s*日?/g,
  /(?<!\d)(?<month>\d{1,2})\s*月\s*(?<day>\d{1,2})\s*日/g,
];

const META_DATE_RE = /申请日期|申请时间|开票日期|打印日期|生成日期|账单日期|统计日期|行程时间|行程起止|起止日期|日期范围|报销日期/;
const TOTAL_RE = /合计|总计|共计|总金额|费用合计|订单合计|应付金额|实付金额/;
const DISTANCE_RE = /^(?:公里|千米|km)/i;

export function normalizeText(value = "") {
  return String(value)
    .replace(/[０-９]/g, (char) => String(char.charCodeAt(0) - 0xff10))
    .replace(/，/g, ",")
    .replace(/．/g, ".")
    .replace(/：/g, ":")
    .replace(/／/g, "/")
    .replace(/－/g, "-")
    .replace(/￥/g, "¥")
    .replace(/[\u00a0\u2000-\u200b]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatDate(month, day) {
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) {
    return "";
  }
  return `${m}.${d}`;
}

export function normalizeDateInput(value) {
  const text = normalizeText(value);
  const match = text.match(/(?:20\d{2}\D+)?(\d{1,2})\D+(\d{1,2})/);
  return match ? formatDate(match[1], match[2]) : "";
}

export function parseTripMetadataFromFilename(filename = "") {
  const normalized = normalizeText(filename);
  const didiId = normalized.match(/滴滴(?:出行)?(?:电子发票|行程报销单|行程单)_(\d{5,})/i);
  if (didiId) {
    return {
      total: null,
      count: null,
      orderKey: `didi:${didiId[1]}`,
      provider: "滴滴",
      kind: /发票/.test(normalized) ? "invoice" : "itinerary",
    };
  }
  const bracketed = normalized.match(/【([^】]+)】/)?.[1] ?? "";
  const provider = (bracketed || normalized)
    .split(/-\d+(?:\.\d+)?\s*元/)[0]
    .replace(/高德打车电子(?:发票|行程单).*$/i, "")
    .trim();
  const orderKey = bracketed || normalized
    .replace(/高德打车电子(?:发票|行程单)/g, "")
    .replace(/\.pdf$/i, "")
    .trim();
  const kind = /行程单/.test(normalized) ? "itinerary" : /发票/.test(normalized) ? "invoice" : "unknown";
  const combined = normalized.match(/(?:^|[-—_【\s])(?<total>\d{1,7}(?:\.\d{1,2})?)\s*元\s*[-—_]\s*(?<count>\d{1,4})\s*个?行程/);
  if (combined) {
    return {
      total: Number(combined.groups.total),
      count: Number(combined.groups.count),
      orderKey,
      provider,
      kind,
    };
  }

  const totalMatch = normalized.match(/(?:^|[-—_【\s])(\d{1,7}(?:\.\d{1,2})?)\s*元/);
  const countMatch = normalized.match(/(?:^|[-—_【\s])(\d{1,4})\s*个?行程/);
  return {
    total: totalMatch ? Number(totalMatch[1]) : null,
    count: countMatch ? Number(countMatch[1]) : null,
    orderKey,
    provider,
    kind,
  };
}

function isKnownNumber(value) {
  return value !== null && value !== "" && Number.isFinite(Number(value));
}

function completeRowTotal(trips) {
  if (!trips.length || trips.some((trip) => !isKnownNumber(trip.amount))) return null;
  return trips.reduce((sum, trip) => sum + Number(trip.amount), 0);
}

export function mergeDocumentResults(records) {
  const groups = new Map();
  records.forEach((record, index) => {
    const metadata = parseTripMetadataFromFilename(record.name);
    const key = metadata.orderKey || `file:${record.name}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...record, metadata, index });
  });

  const merged = {
    trips: [],
    totalCents: 0,
    filesWithTotal: 0,
    warnings: [],
    rawSections: [],
    statuses: Array(records.length).fill("已读取"),
  };

  for (const groupRecords of groups.values()) {
    const isDidi = groupRecords.some((record) => String(record.metadata.orderKey).startsWith("didi:"));
    const detailCandidates = groupRecords
      .filter((record) => record.metadata.kind === "itinerary")
      .sort((a, b) => b.result.trips.length - a.result.trips.length);
    const fallbackCandidates = [...groupRecords].sort((a, b) => b.result.trips.length - a.result.trips.length);
    const detailRecord = detailCandidates[0] ?? fallbackCandidates[0];
    const invoiceRecord = groupRecords.find((record) => record.metadata.kind === "invoice");
    if (isDidi && !detailCandidates.length) {
      merged.warnings.push("滴滴电子发票已识别，请继续上传同一编号的行程报销单，才能提取每次日期和费用。");
      groupRecords.forEach((record) => { merged.statuses[record.index] = "待上传行程单"; });
      groupRecords.forEach((record) => {
        merged.rawSections.push(`===== ${record.name} =====\n${record.result.rawText || "未提取到文本"}`);
      });
      continue;
    }
    const metadataRecord = detailRecord ?? invoiceRecord ?? groupRecords[0];

    const expectedCount = detailRecord?.metadata.count
      ?? invoiceRecord?.metadata.count
      ?? detailRecord?.result.declaredCount
      ?? invoiceRecord?.result.declaredCount
      ?? detailRecord?.result.trips.length
      ?? 0;

    const groupTotalCandidates = [
      invoiceRecord?.metadata.total,
      invoiceRecord?.result.declaredTotal,
      detailRecord?.metadata.total,
      detailRecord?.result.declaredTotal,
      completeRowTotal(detailRecord?.result.trips ?? []),
    ];
    const groupTotal = groupTotalCandidates.find(isKnownNumber) ?? null;
    const provider = metadataRecord?.metadata.provider || metadataRecord?.name || "手动添加";
    const groupTrips = (detailRecord?.result.trips ?? []).map((trip) => ({ ...trip, source: trip.source || provider }));

    for (let tripIndex = groupTrips.length; tripIndex < expectedCount; tripIndex += 1) {
      groupTrips.push({ date: "", amount: null, source: provider });
    }

    if (expectedCount === 1 && groupTrips.length === 1 && !isKnownNumber(groupTrips[0].amount) && isKnownNumber(groupTotal)) {
      groupTrips[0].amount = Number(groupTotal);
    } else if (expectedCount > 1 && isKnownNumber(groupTotal)) {
      groupTrips.forEach((trip) => {
        if (!isKnownNumber(trip.amount)) {
          trip.sharedTotal = Number(groupTotal);
          trip.sourceTripCount = expectedCount;
        }
      });
    }
    merged.trips.push(...groupTrips);

    if (isKnownNumber(groupTotal)) {
      merged.totalCents += Math.round(Number(groupTotal) * 100);
      merged.filesWithTotal += 1;
    } else {
      merged.warnings.push(`${provider} 未识别到总金额。`);
    }

    if (expectedCount && detailRecord?.result.trips.length > expectedCount) {
      merged.warnings.push(`${provider} 标注 ${expectedCount} 次，但识别到 ${detailRecord.result.trips.length} 个日期，请核对。`);
    }

    const paired = groupRecords.some((record) => record.metadata.kind === "invoice")
      && groupRecords.some((record) => record.metadata.kind === "itinerary");
    const status = `${paired ? "已配对 · " : ""}${expectedCount} 次 · ${isKnownNumber(groupTotal) ? `¥${Number(groupTotal).toFixed(2)}` : "金额待核对"}`;
    groupRecords.forEach((record) => { merged.statuses[record.index] = status; });
    groupRecords.forEach((record) => {
      merged.rawSections.push(`===== ${record.name} =====\n${record.result.rawText || "未提取到文本"}`);
    });
  }

  merged.trips.sort((a, b) => {
    const aDate = normalizeDateInput(a.date);
    const bDate = normalizeDateInput(b.date);
    if (!aDate && !bDate) return 0;
    if (!aDate) return 1;
    if (!bDate) return -1;
    const [aMonth, aDay] = aDate.split(".").map(Number);
    const [bMonth, bDay] = bDate.split(".").map(Number);
    return (a.year ?? 9999) - (b.year ?? 9999) || aMonth - bMonth || aDay - bDay;
  });

  const missingDateCount = merged.trips.filter((trip) => !normalizeDateInput(trip.date)).length;
  if (missingDateCount) {
    merged.warnings.unshift(
      `已合并为 ${merged.trips.length} 次行程，但有 ${missingDateCount} 次缺少日期。请补充对应行程单或在下方手动填写。`,
    );
  }

  return {
    trips: merged.trips,
    declaredTotal: merged.filesWithTotal ? merged.totalCents / 100 : null,
    declaredCount: merged.trips.length,
    warnings: merged.warnings,
    rawText: merged.rawSections.join("\n\n"),
    statuses: merged.statuses,
  };
}

function dateRanges(text) {
  const ranges = [];
  for (const pattern of DATE_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const date = formatDate(match.groups.month, match.groups.day);
      if (date) {
        ranges.push({
          date,
          year: match.groups.year ? Number(match.groups.year) : null,
          index: match.index,
          end: match.index + match[0].length,
        });
      }
      if (match.index === pattern.lastIndex) pattern.lastIndex += 1;
    }
  }
  const sorted = ranges.sort((a, b) => a.index - b.index || b.end - a.end);
  const unique = [];
  for (const range of sorted) {
    if (!overlaps(range.index, range.end, unique)) unique.push(range);
  }
  return unique;
}

function overlaps(index, end, ranges) {
  return ranges.some((range) => index < range.end && end > range.index);
}

function extractAmount(text, dateSpans = []) {
  const normalized = normalizeText(text);
  if (!normalized || TOTAL_RE.test(normalized)) return null;

  const explicit = [];
  const explicitPattern = /(?:¥\s*(\d{1,6}(?:\.\d{1,2})?)|(\d{1,6}(?:\.\d{1,2})?)\s*元)/g;
  let match;
  while ((match = explicitPattern.exec(normalized)) !== null) {
    const value = Number(match[1] ?? match[2]);
    if (Number.isFinite(value)) explicit.push({ value, index: match.index });
  }
  if (explicit.length) return explicit.at(-1).value;

  const candidates = [];
  const numberPattern = /\d{1,6}(?:\.\d{1,2})?/g;
  while ((match = numberPattern.exec(normalized)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (overlaps(start, end, dateSpans)) continue;

    const before = normalized.slice(Math.max(0, start - 2), start);
    const after = normalized.slice(end, end + 3);
    if (/\d:$/.test(before) || /^:\d/.test(after)) continue;
    if (DISTANCE_RE.test(after.trim())) continue;
    if (/^[次笔单页号]/.test(after.trim())) continue;

    const value = Number(match[0]);
    if (!Number.isFinite(value) || value > 100000) continue;
    candidates.push({ value, index: start, decimal: match[0].includes(".") });
  }

  const decimals = candidates.filter((candidate) => candidate.decimal);
  return (decimals.at(-1) ?? candidates.at(-1))?.value ?? null;
}

function findDeclaredTotal(text) {
  const lines = text.split("\n").map(normalizeText).filter(Boolean);
  const candidates = [];
  for (const line of lines) {
    if (!TOTAL_RE.test(line)) continue;
    const amounts = [...line.matchAll(/(?:¥\s*)?(\d{1,7}(?:\.\d{1,2})?)\s*(?:元)?/g)]
      .filter((match) => match[0].includes("¥") || match[0].includes("元") || match[1].includes("."))
      .map((match) => Number(match[1]))
      .filter(Number.isFinite);
    if (amounts.length) candidates.push(amounts.at(-1));
  }
  return candidates.length ? candidates.at(-1) : null;
}

function findDeclaredCount(text) {
  const patterns = [
    /共\s*(?:计)?\s*(\d{1,4})\s*(?:笔|次|单)(?:行程|订单)?/,
    /(\d{1,4})\s*笔\s*行程/,
    /行程\s*(?:共|合计)?\s*(\d{1,4})\s*(?:笔|次|单)/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  return null;
}

function isMetadataDate(line, dates) {
  if (!META_DATE_RE.test(line)) return false;
  if (dates.length > 1 && /至|到|~|—/.test(line)) return true;
  return !/上车|出发|乘车|用车/.test(line);
}

const DIDI_BOARDING_RE = /(?<!\d)(?<month>\d{1,2})-(?<day>\d{1,2})\s+\d{1,2}:\d{2}/;
const DIDI_VEHICLES = ["特惠快车", "豪华车", "出租车", "优享", "专车", "快车", "拼车", "轻享"];

function isDidiItineraryText(text) {
  return /上车时间|滴滴出行\s*[-·]?\s*行程单|共\s*\d+\s*笔\s*行程/.test(text);
}

function isDidiInvoiceText(text) {
  return /滴滴/.test(text) && /电子发票|发票号码|旅客运输服务/.test(text) && !/上车时间/.test(text);
}

function didiFare(text) {
  const fares = [...text.matchAll(/(?<!\d)(\d{1,6}\.\d{2})(?!\d)/g)].map((match) => Number(match[1]));
  return fares.length ? fares.at(-1) : null;
}

function didiVehicle(text) {
  return DIDI_VEHICLES.find((name) => text.includes(name)) || "";
}

function didiYear(text, month) {
  const range = text.match(/行程起止日期[:：]?\s*(20\d{2})-(\d{1,2})-\d{1,2}\s*至\s*(20\d{2})-(\d{1,2})-\d{1,2}/);
  if (range) {
    const startYear = Number(range[1]);
    const endYear = Number(range[3]);
    if (startYear === endYear) return startYear;
    return Number(month) < Number(range[2]) ? endYear : startYear;
  }
  const single = text.match(/(?:申请日期|开票日期)[:：]?\s*(20\d{2})/);
  return single ? Number(single[1]) : null;
}

function detectDidiTrips(flatLines, allText) {
  const trips = [];
  for (let i = 0; i < flatLines.length; i += 1) {
    const line = flatLines[i].text;
    if (META_DATE_RE.test(line) || /至/.test(line)) continue;
    const match = line.match(DIDI_BOARDING_RE);
    if (!match) continue;
    const date = formatDate(match.groups.month, match.groups.day);
    if (!date) continue;
    let amount = didiFare(line);
    let vehicle = didiVehicle(line);
    for (let offset = 1; offset <= 4 && (amount === null || !vehicle); offset += 1) {
      const next = flatLines[i + offset];
      if (!next || next.pageIndex !== flatLines[i].pageIndex) break;
      if (DIDI_BOARDING_RE.test(next.text) || META_DATE_RE.test(next.text)) break;
      if (amount === null) amount = didiFare(next.text);
      if (!vehicle) vehicle = didiVehicle(next.text);
    }
    for (let offset = 1; offset <= 3 && !vehicle; offset += 1) {
      const previous = flatLines[i - offset];
      if (!previous || previous.pageIndex !== flatLines[i].pageIndex) break;
      if (DIDI_BOARDING_RE.test(previous.text)) break;
      vehicle = didiVehicle(previous.text);
    }
    trips.push({
      date,
      year: didiYear(allText, match.groups.month),
      amount,
      page: flatLines[i].pageIndex + 1,
      source: vehicle ? `滴滴·${vehicle}` : "滴滴",
    });
  }
  return trips;
}

function findDidiInvoiceTotal(text) {
  const lines = text.split("\n").map(normalizeText).filter(Boolean);
  for (const line of lines) {
    if (!/价税合计/.test(line)) continue;
    const amounts = [...line.matchAll(/(\d{1,7}\.\d{2})/g)].map((match) => Number(match[1]));
    if (amounts.length) return amounts.at(-1);
  }
  const upperIndex = text.search(/[壹贰叁肆伍陆柒捌玖拾佰仟万零]+圆/);
  if (upperIndex >= 0) {
    const before = text.slice(Math.max(0, upperIndex - 40), upperIndex);
    const amounts = [...before.matchAll(/(\d{1,7}\.\d{2})/g)];
    if (amounts.length) return Number(amounts.at(-1)[1]);
  }
  return null;
}

export function detectTripsFromPages(pages) {
  const flatLines = [];
  pages.forEach((pageLines, pageIndex) => {
    pageLines.forEach((line, lineIndex) => {
      const text = normalizeText(typeof line === "string" ? line : line.text);
      if (text) flatLines.push({ text, pageIndex, lineIndex });
    });
  });

  const allText = flatLines.map((line) => line.text).join("\n");
  if (isDidiInvoiceText(allText)) {
    return {
      trips: [],
      declaredTotal: findDidiInvoiceTotal(allText),
      declaredCount: null,
      warnings: [],
      rawText: allText,
    };
  }
  if (isDidiItineraryText(allText)) {
    const didiTrips = detectDidiTrips(flatLines, allText);
    if (didiTrips.length) {
      const declaredTotal = findDeclaredTotal(allText);
      const declaredCount = findDeclaredCount(allText);
      const warnings = [];
      if (declaredCount !== null && declaredCount !== didiTrips.length) {
        warnings.push(`PDF 标注共 ${declaredCount} 次，但识别到 ${didiTrips.length} 行，请核对明细。`);
      }
      if (didiTrips.some((trip) => !Number.isFinite(trip.amount))) {
        warnings.push("部分行程未识别到金额，请补充后再使用总结。");
      }
      return { trips: didiTrips, declaredTotal, declaredCount, warnings, rawText: allText };
    }
  }
  const trips = [];

  for (let i = 0; i < flatLines.length; i += 1) {
    const current = flatLines[i];
    const dates = dateRanges(current.text);
    if (!dates.length || isMetadataDate(current.text, dates)) continue;

    const nextSamePage = [];
    for (let offset = 1; offset <= 3; offset += 1) {
      const next = flatLines[i + offset];
      if (!next || next.pageIndex !== current.pageIndex) break;
      if (dateRanges(next.text).length) break;
      nextSamePage.push(next.text);
    }

    const blockLines = [current.text, ...nextSamePage];
    let amount = null;
    for (let blockIndex = 0; blockIndex < blockLines.length; blockIndex += 1) {
      const candidateLine = blockLines[blockIndex];
      const spans = blockIndex === 0 ? dates : [];
      const candidate = extractAmount(candidateLine, spans);
      if (candidate !== null) {
        amount = candidate;
        if (/¥|元/.test(candidateLine)) break;
      }
    }

    for (const date of dates) {
      trips.push({ date: date.date, year: date.year, amount, page: current.pageIndex + 1 });
    }
  }

  const declaredTotal = findDeclaredTotal(allText);
  const declaredCount = findDeclaredCount(allText);
  const knownTotal = trips.reduce((sum, trip) => sum + (Number.isFinite(trip.amount) ? trip.amount : 0), 0);
  const missing = trips.filter((trip) => !Number.isFinite(trip.amount));

  if (declaredTotal !== null && missing.length === 1) {
    missing[0].amount = Math.max(0, Number((declaredTotal - knownTotal).toFixed(2)));
  }

  const warnings = [];
  if (!trips.length) warnings.push("没有识别到行程日期，请手动添加行程。");
  if (declaredCount !== null && trips.length && declaredCount !== trips.length) {
    warnings.push(`PDF 标注共 ${declaredCount} 次，但识别到 ${trips.length} 行，请核对明细。`);
  }
  if (trips.some((trip) => !Number.isFinite(trip.amount))) {
    warnings.push("部分行程未识别到金额，请补充后再使用总结。");
  }

  return { trips, declaredTotal, declaredCount, warnings, rawText: allText };
}

export function buildSummary(trips, total) {
  const dates = trips.map((trip) => normalizeDateInput(trip.date)).filter(Boolean);
  const missingCount = Math.max(0, trips.length - dates.length);
  const totalNumber = Number(total);
  const amount = Number.isFinite(totalNumber) ? totalNumber.toFixed(2) : "0.00";
  let datePhrase;
  if (!dates.length) {
    datePhrase = "行程日期待补充";
  } else if (missingCount) {
    datePhrase = `已填写日期为${dates.join("、")}，另有${missingCount}次日期待补充`;
  } else {
    datePhrase = `分别是${dates.join("、")}`;
  }
  return `共计打车${trips.length}次，${datePhrase}，共计${amount}元。`;
}
