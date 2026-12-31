import * as pdfjsLib from "./vendor/pdf.min.mjs";
import { buildSummary, detectTripsFromPages, mergeDocumentResults, normalizeDateInput } from "./parser.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdf.worker.min.mjs";

const elements = {
  fileInput: document.querySelector("#fileInput"),
  dropZone: document.querySelector("#dropZone"),
  dropTitle: document.querySelector("#dropTitle"),
  dropHint: document.querySelector("#dropHint"),
  chooseLabel: document.querySelector("#chooseLabel"),
  appendButton: document.querySelector("#appendButton"),
  fileList: document.querySelector("#fileList"),
  progress: document.querySelector("#progress"),
  progressFill: document.querySelector("#progressFill"),
  progressText: document.querySelector("#progressText"),
  resetButton: document.querySelector("#resetButton"),
  resultSection: document.querySelector("#resultSection"),
  summaryText: document.querySelector("#summaryText"),
  tripCount: document.querySelector("#tripCount"),
  dateOverview: document.querySelector("#dateOverview"),
  totalAmount: document.querySelector("#totalAmount"),
  notice: document.querySelector("#notice"),
  tripRows: document.querySelector("#tripRows"),
  rowTemplate: document.querySelector("#tripRowTemplate"),
  copyButton: document.querySelector("#copyButton"),
  copyLabel: document.querySelector("#copyLabel"),
  rawText: document.querySelector("#rawText"),
};

let trips = [];
let documents = [];
let readErrors = [];
let declaredTotal = null;
let reading = false;
let queuedFiles = [];

function hasAmount(value) {
  return value !== null && value !== "" && Number.isFinite(Number(value));
}

function fileKey(file) {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

function bytesLabel(size) {
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function sourceLabel(filename = "") {
  const bracketed = filename.match(/【([^】]+)】/)?.[1] ?? filename;
  return bracketed.split(/-\d+(?:\.\d+)?元/)[0].replace(/高德打车电子发票\.pdf$/i, "").trim() || "未命名";
}

function setProgress(current, total, text) {
  elements.progress.hidden = false;
  elements.progressFill.style.width = `${Math.round((current / Math.max(total, 1)) * 100)}%`;
  elements.progressText.textContent = text;
}

function updateUploadMode() {
  const hasFiles = documents.length > 0 || elements.fileList.querySelector(".file-item");
  elements.dropTitle.textContent = hasFiles ? "继续追加打车行程单" : "选择或拖入打车行程单";
  elements.dropHint.textContent = hasFiles ? "已选文件会保留，同一订单不会重复计算" : "PDF · 可一次上传多份";
  elements.chooseLabel.textContent = hasFiles ? "继续追加" : "选择 PDF";
  elements.appendButton.hidden = !hasFiles;
  elements.resetButton.hidden = !hasFiles;
}

function createFileItem(file, statusText = "等待读取") {
  elements.fileList.querySelector(":scope > .notice")?.remove();
  if (!documents.some((document) => document.key === fileKey(file))) {
    elements.fileList.querySelector(`[data-key="${CSS.escape(fileKey(file))}"]`)?.remove();
  }
  const item = document.createElement("div");
  item.className = "file-item";
  item.dataset.key = fileKey(file);
  const name = document.createElement("span");
  name.className = "file-item-name";
  name.textContent = `${file.name} · ${bytesLabel(file.size)}`;
  const status = document.createElement("span");
  status.className = "file-item-status";
  status.textContent = statusText;
  item.append(name, status);
  elements.fileList.append(item);
  return status;
}

function joinTextItems(items) {
  const cleaned = items
    .filter((item) => item.str?.trim())
    .map((item) => ({
      text: item.str.trim(),
      x: Number(item.transform?.[4] ?? 0),
      y: Number(item.transform?.[5] ?? 0),
      width: Number(item.width ?? 0),
      height: Math.abs(Number(item.height ?? item.transform?.[3] ?? 10)),
    }));

  const lines = [];
  for (const item of cleaned) {
    const tolerance = Math.max(2, Math.min(5, item.height * 0.35));
    let line = lines.find((candidate) => Math.abs(candidate.y - item.y) <= tolerance);
    if (!line) {
      line = { y: item.y, items: [] };
      lines.push(line);
    }
    line.items.push(item);
    line.y = (line.y * (line.items.length - 1) + item.y) / line.items.length;
  }

  return lines
    .sort((a, b) => b.y - a.y)
    .map((line) => {
      const ordered = line.items.sort((a, b) => a.x - b.x);
      let text = "";
      let previousEnd = null;
      for (const item of ordered) {
        const gap = previousEnd === null ? 0 : item.x - previousEnd;
        const needsSpace = text && gap > Math.max(1.5, item.height * 0.12);
        text += `${needsSpace ? " " : ""}${item.text}`;
        previousEnd = Math.max(previousEnd ?? item.x, item.x + item.width);
      }
      return { text };
    });
}

async function extractPdf(file, onPage) {
  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({
    data,
    cMapUrl: "./vendor/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "./vendor/standard_fonts/",
    wasmUrl: "./vendor/wasm/",
    imageResourcesPath: "./vendor/image_decoders/",
  });
  const pdf = await loadingTask.promise;
  const pages = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    pages.push(joinTextItems(content.items));
    onPage?.(pageNumber, pdf.numPages);
    page.cleanup();
  }
  await pdf.destroy();
  return pages;
}

function calculateRowsTotal() {
  if (!trips.length || trips.some((trip) => !hasAmount(trip.amount))) return null;
  return Number(trips.reduce((sum, trip) => sum + Number(trip.amount), 0).toFixed(2));
}

function updateSummary() {
  const dates = trips.map((trip) => normalizeDateInput(trip.date)).filter(Boolean);
  const missingCount = Math.max(0, trips.length - dates.length);
  elements.tripCount.textContent = String(trips.length);
  elements.dateOverview.textContent = dates.length
    ? `${dates.join("、")}${missingCount ? ` · 另 ${missingCount} 次待补充` : ""}`
    : trips.length
      ? `待补充 ${missingCount} 次`
      : "—";
  const total = declaredTotal ?? calculateRowsTotal();
  elements.totalAmount.textContent = total === null ? "待核对" : Number(total).toFixed(2);
  let summary = buildSummary(trips, total ?? 0);
  if (total === null) summary = summary.replace(/共计0\.00元。$/, "费用待核对。");
  elements.summaryText.value = summary;
}

function addTripRow(trip = { date: "", amount: null }) {
  const fragment = elements.rowTemplate.content.cloneNode(true);
  const row = fragment.querySelector(".trip-row");
  const dateText = normalizeDateInput(trip.date);
  const dateCell = row.querySelector(".date-cell");
  const amountCell = row.querySelector(".amount-cell");
  const sourceName = row.querySelector(".source-name");
  dateCell.textContent = dateText || "待补充";
  dateCell.classList.toggle("pending", !dateText);
  if (hasAmount(trip.amount)) {
    amountCell.textContent = `¥${Number(trip.amount).toFixed(2)}`;
  } else if (hasAmount(trip.sharedTotal)) {
    amountCell.textContent = `${trip.sourceTripCount}次合计 ¥${Number(trip.sharedTotal).toFixed(2)}`;
    amountCell.title = `该发票共 ${trip.sourceTripCount} 次行程，合计 ${Number(trip.sharedTotal).toFixed(2)} 元，无法从发票拆分单次费用`;
  } else {
    amountCell.textContent = "待补充";
    amountCell.classList.add("pending");
  }
  sourceName.textContent = sourceLabel(trip.source);
  sourceName.title = trip.source || "未命名";
  elements.tripRows.append(fragment);
  refreshRowIndexes();
}

function refreshRowIndexes() {
  [...elements.tripRows.querySelectorAll(".trip-row")].forEach((row, index) => {
    row.querySelector(".row-index").textContent = String(index + 1).padStart(2, "0");
  });
}

function renderResults(result) {
  const wasHidden = elements.resultSection.hidden;
  trips = result.trips.map((trip) => ({ ...trip }));
  const rowTotal = trips.length && trips.every((trip) => hasAmount(trip.amount))
    ? Number(trips.reduce((sum, trip) => sum + Number(trip.amount), 0).toFixed(2))
    : null;
  declaredTotal = result.declaredTotal ?? rowTotal ?? null;
  elements.tripRows.replaceChildren();
  if (trips.length) trips.forEach(addTripRow);
  else elements.tripRows.innerHTML = '<p class="empty-trips">没有识别到行程。</p>';
  elements.rawText.textContent = result.rawText || "未提取到文本。";

  const messages = [...readErrors, ...result.warnings];
  if (messages.length) {
    elements.notice.textContent = messages.join(" ");
    elements.notice.hidden = false;
  } else {
    elements.notice.hidden = true;
    elements.notice.textContent = "";
  }

  updateSummary();
  elements.resultSection.hidden = false;
  updateUploadMode();
  if (wasHidden) elements.resultSection.scrollIntoView({ behavior: "smooth", block: "start" });
}

function markSkipped(file) {
  const key = fileKey(file);
  const existing = documents.find((document) => document.key === key);
  if (existing) {
    existing.status.textContent = "已跳过 · 重复文件";
    existing.status.classList.add("skipped");
    existing.status.classList.remove("error");
    return;
  }
  const status = createFileItem(file, "已跳过 · 重复文件");
  status.classList.add("skipped");
}

async function processFiles(fileList) {
  const files = [...fileList].filter((file) => file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf"));
  elements.fileInput.value = "";
  if (!files.length) {
    if (!documents.length && !elements.fileList.querySelector(".file-item")) {
      elements.fileList.innerHTML = '<div class="notice">请选择 PDF 文件。</div>';
    }
    return;
  }
  if (reading) {
    queuedFiles.push(...files);
    return;
  }

  const fresh = [];
  const skippedNames = [];
  const seen = new Set(documents.map((document) => document.key));
  for (const file of files) {
    const key = fileKey(file);
    if (seen.has(key) || fresh.some((item) => item.key === key)) {
      markSkipped(file);
      skippedNames.push(file.name);
    } else {
      fresh.push({ key, file });
    }
  }

  updateUploadMode();
  if (!fresh.length) {
    setProgress(1, 1, "没有追加新文件");
    const skipText = `${skippedNames.join("、")} 已存在，未重复计算。`;
    elements.notice.hidden = false;
    elements.notice.textContent = elements.notice.textContent.includes("未重复计算")
      ? elements.notice.textContent
      : `${skipText}${elements.notice.textContent ? ` ${elements.notice.textContent}` : ""}`;
    return;
  }

  reading = true;
  elements.appendButton.disabled = true;
  elements.resetButton.disabled = true;
  const batchErrors = [];
  try {
    for (let index = 0; index < fresh.length; index += 1) {
      const { key, file } = fresh[index];
      const status = createFileItem(file);
      status.textContent = "正在读取";
      try {
        const pages = await extractPdf(file, (page, totalPages) => {
          const completed = index + page / totalPages;
          setProgress(completed, fresh.length, `正在读取 ${file.name} · 第 ${page}/${totalPages} 页`);
        });
        const result = detectTripsFromPages(pages);
        documents.push({ key, name: file.name, result, status });
        status.textContent = "已解析";
      } catch (error) {
        console.error(error);
        status.textContent = "读取失败";
        status.classList.add("error");
        const message = `${file.name} 读取失败`;
        batchErrors.push(message);
        if (!readErrors.includes(message)) readErrors.push(message);
      }
    }

    setProgress(fresh.length, fresh.length, batchErrors.length ? "已完成，部分文件读取失败" : "识别完成");
    const result = mergeDocumentResults(documents.map(({ name, result: documentResult }) => ({ name, result: documentResult })));
    result.statuses.forEach((text, index) => {
      const status = documents[index].status;
      status.classList.remove("skipped", "error");
      status.textContent = text;
    });
    if (skippedNames.length) {
      result.warnings.unshift(`${skippedNames.join("、")} 已存在，未重复计算。`);
    }
    renderResults(result);
  } finally {
    reading = false;
    elements.appendButton.disabled = false;
    elements.resetButton.disabled = false;
    updateUploadMode();
    if (queuedFiles.length) {
      const pending = queuedFiles;
      queuedFiles = [];
      await processFiles(pending);
    }
  }
}

elements.fileInput.addEventListener("change", (event) => processFiles(event.target.files));
elements.appendButton.addEventListener("click", () => elements.fileInput.click());

for (const eventName of ["dragenter", "dragover"]) {
  elements.dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    elements.dropZone.classList.add("dragging");
  });
}

for (const eventName of ["dragleave", "drop"]) {
  elements.dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    elements.dropZone.classList.remove("dragging");
  });
}

elements.dropZone.addEventListener("drop", (event) => processFiles(event.dataTransfer.files));

elements.copyButton.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(elements.summaryText.value.trim());
  } catch {
    elements.summaryText.select();
    document.execCommand("copy");
  }
  elements.copyLabel.textContent = "已复制";
  window.setTimeout(() => { elements.copyLabel.textContent = "复制文案"; }, 1600);
});

elements.resetButton.addEventListener("click", () => {
  if (reading) return;
  documents = [];
  trips = [];
  readErrors = [];
  declaredTotal = null;
  elements.fileInput.value = "";
  elements.fileList.replaceChildren();
  elements.progress.hidden = true;
  elements.progressFill.style.width = "0";
  elements.resultSection.hidden = true;
  elements.notice.hidden = true;
  elements.notice.textContent = "";
  elements.tripRows.replaceChildren();
  updateUploadMode();
  elements.dropZone.scrollIntoView({ behavior: "smooth", block: "center" });
});
