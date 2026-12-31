import * as pdfjsLib from "./vendor/pdf.min.mjs";
import { buildSummary, detectTripsFromPages, mergeDocumentResults, normalizeDateInput } from "./parser.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdf.worker.min.mjs";

const elements = {
  fileInput: document.querySelector("#fileInput"),
  dropZone: document.querySelector("#dropZone"),
  fileList: document.querySelector("#fileList"),
  progress: document.querySelector("#progress"),
  progressFill: document.querySelector("#progressFill"),
  progressText: document.querySelector("#progressText"),
  resetButton: document.querySelector("#resetButton"),
  resultSection: document.querySelector("#resultSection"),
  summaryText: document.querySelector("#summaryText"),
  tripCount: document.querySelector("#tripCount"),
  dateOverview: document.querySelector("#dateOverview"),
  totalInput: document.querySelector("#totalInput"),
  notice: document.querySelector("#notice"),
  tripRows: document.querySelector("#tripRows"),
  rowTemplate: document.querySelector("#tripRowTemplate"),
  addTripButton: document.querySelector("#addTripButton"),
  copyButton: document.querySelector("#copyButton"),
  copyLabel: document.querySelector("#copyLabel"),
  rawText: document.querySelector("#rawText"),
};

let trips = [];
let warnings = [];

function hasAmount(value) {
  return value !== null && value !== "" && Number.isFinite(Number(value));
}

function bytesLabel(size) {
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function sourceLabel(filename = "") {
  const bracketed = filename.match(/【([^】]+)】/)?.[1] ?? filename;
  return bracketed.split(/-\d+(?:\.\d+)?元/)[0].replace(/高德打车电子发票\.pdf$/i, "").trim() || "手动添加";
}

function setProgress(current, total, text) {
  elements.progress.hidden = false;
  elements.progressFill.style.width = `${Math.round((current / Math.max(total, 1)) * 100)}%`;
  elements.progressText.textContent = text;
}

function createFileItem(file) {
  const item = document.createElement("div");
  item.className = "file-item";
  const name = document.createElement("span");
  name.className = "file-item-name";
  name.textContent = `${file.name} · ${bytesLabel(file.size)}`;
  const status = document.createElement("span");
  status.className = "file-item-status";
  status.textContent = "等待读取";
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
    : `待补充 ${missingCount} 次`;
  elements.summaryText.value = buildSummary(trips, elements.totalInput.value);
}

function syncTripsFromRows({ updateTotal = false } = {}) {
  const rows = [...elements.tripRows.querySelectorAll(".trip-row")];
  trips = rows.map((row) => {
    const amountValue = row.querySelector(".amount-input").value;
    return {
      date: row.querySelector(".date-input").value,
      amount: amountValue === "" ? null : Number(amountValue),
      source: row.dataset.source || "",
      sharedTotal: row.dataset.sharedTotal ? Number(row.dataset.sharedTotal) : null,
      sourceTripCount: row.dataset.sourceTripCount ? Number(row.dataset.sourceTripCount) : null,
    };
  });
  if (updateTotal) {
    const rowsTotal = calculateRowsTotal();
    if (rowsTotal !== null) elements.totalInput.value = rowsTotal.toFixed(2);
  }
  updateSummary();
}

function addTripRow(trip = { date: "", amount: null }) {
  const fragment = elements.rowTemplate.content.cloneNode(true);
  const row = fragment.querySelector(".trip-row");
  const dateInput = row.querySelector(".date-input");
  const amountInput = row.querySelector(".amount-input");
  const sourceName = row.querySelector(".source-name");
  dateInput.value = trip.date ?? "";
  amountInput.value = hasAmount(trip.amount) ? Number(trip.amount).toFixed(2) : "";
  row.dataset.source = trip.source ?? "";
  if (hasAmount(trip.sharedTotal)) row.dataset.sharedTotal = String(trip.sharedTotal);
  if (trip.sourceTripCount) row.dataset.sourceTripCount = String(trip.sourceTripCount);
  sourceName.textContent = sourceLabel(trip.source);
  sourceName.title = trip.source || "手动添加";
  if (!hasAmount(trip.amount) && hasAmount(trip.sharedTotal)) {
    const sharedLabel = `${trip.sourceTripCount}次合计¥${Number(trip.sharedTotal).toFixed(2)}`;
    amountInput.placeholder = sharedLabel;
    amountInput.title = `该发票共 ${trip.sourceTripCount} 次行程，合计 ${Number(trip.sharedTotal).toFixed(2)} 元，无法从发票拆分单次费用`;
  }

  dateInput.addEventListener("input", () => syncTripsFromRows());
  dateInput.addEventListener("blur", () => {
    const normalized = normalizeDateInput(dateInput.value);
    if (normalized) dateInput.value = normalized;
    syncTripsFromRows();
  });
  amountInput.addEventListener("input", () => syncTripsFromRows({ updateTotal: true }));
  row.querySelector(".delete-button").addEventListener("click", () => {
    row.remove();
    refreshRowIndexes();
    syncTripsFromRows({ updateTotal: true });
  });

  elements.tripRows.append(fragment);
  refreshRowIndexes();
}

function refreshRowIndexes() {
  [...elements.tripRows.querySelectorAll(".trip-row")].forEach((row, index) => {
    row.querySelector(".row-index").textContent = String(index + 1).padStart(2, "0");
  });
}

function renderResults(result) {
  trips = result.trips.map((trip) => ({ ...trip }));
  warnings = result.warnings;
  elements.tripRows.replaceChildren();
  trips.forEach(addTripRow);
  if (!trips.length) addTripRow();
  syncTripsFromRows();

  const rowTotal = calculateRowsTotal();
  const selectedTotal = result.declaredTotal ?? rowTotal ?? 0;
  elements.totalInput.value = Number(selectedTotal).toFixed(2);
  elements.rawText.textContent = result.rawText || "未提取到文本。若这是扫描件 PDF，请手动填写行程明细。";

  if (warnings.length) {
    elements.notice.textContent = warnings.join(" ");
    elements.notice.hidden = false;
  } else {
    elements.notice.hidden = true;
  }

  updateSummary();
  elements.resultSection.hidden = false;
  elements.resetButton.hidden = false;
  elements.resultSection.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function processFiles(fileList) {
  const files = [...fileList].filter((file) => file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf"));
  if (!files.length) {
    elements.fileList.innerHTML = '<div class="notice">请选择 PDF 文件。</div>';
    return;
  }

  elements.fileList.replaceChildren();
  elements.resultSection.hidden = true;
  const statuses = files.map(createFileItem);
  const documents = [];
  const errors = [];

  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex];
    const status = statuses[fileIndex];
    status.textContent = "正在读取";
    try {
      const pages = await extractPdf(file, (page, totalPages) => {
        const completed = fileIndex + page / totalPages;
        setProgress(completed, files.length, `正在读取 ${file.name} · 第 ${page}/${totalPages} 页`);
      });
      const result = detectTripsFromPages(pages);
      documents.push({ name: file.name, result, status });
      status.textContent = "已解析";
    } catch (error) {
      console.error(error);
      status.textContent = "读取失败";
      status.classList.add("error");
      errors.push(`${file.name} 读取失败`);
    }
  }

  setProgress(files.length, files.length, errors.length ? "已完成，部分文件读取失败" : "识别完成");
  const result = mergeDocumentResults(documents.map(({ name, result: documentResult }) => ({ name, result: documentResult })));
  result.statuses.forEach((text, index) => { documents[index].status.textContent = text; });
  result.warnings.unshift(...errors);
  renderResults(result);
}

elements.fileInput.addEventListener("change", (event) => processFiles(event.target.files));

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

elements.addTripButton.addEventListener("click", () => {
  addTripRow();
  syncTripsFromRows();
  elements.tripRows.querySelector(".trip-row:last-child .date-input")?.focus();
});

elements.totalInput.addEventListener("input", updateSummary);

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
  elements.fileInput.value = "";
  elements.fileList.replaceChildren();
  elements.progress.hidden = true;
  elements.resultSection.hidden = true;
  elements.resetButton.hidden = true;
  elements.dropZone.scrollIntoView({ behavior: "smooth", block: "center" });
});
