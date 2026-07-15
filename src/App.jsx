import { useEffect, useMemo, useState } from "react";
import {
  BarChart3,
  CalendarClock,
  CheckCircle2,
  ClipboardList,
  Copy,
  FileText,
  Link as LinkIcon,
  RefreshCw,
  TimerReset,
  Upload,
  Users,
} from "lucide-react";
import JSZip from "jszip";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { createWorker, PSM } from "tesseract.js";
import tesseractWorkerPath from "tesseract.js/dist/worker.min.js?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

const STORAGE_EXAMS = "omr-exams";
const RESULT_PREFIX = "omr-results";
const OPTION_LABELS = ["A", "B", "C", "D", "E"];
const TESSERACT_CORE_PATH = "/tesseract-core";
const TESSERACT_LANG_PATH = "/tessdata";
const SOLUTION_ACCEPT = [
  ".pdf",
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".xlsx",
  ".xls",
  ".csv",
  ".tsv",
  ".txt",
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/csv",
  "text/plain",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
].join(",");
const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp"]);
const TEXT_EXTENSIONS = new Set(["csv", "tsv", "txt"]);

function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

function toDateTimeLocal(date) {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return shifted.toISOString().slice(0, 16);
}

function formatDateTime(value) {
  if (!value) return "-";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function formatClock(ms) {
  const safeMs = Math.max(0, ms);
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function readExams() {
  return readJson(STORAGE_EXAMS, []);
}

function writeExams(exams) {
  writeJson(STORAGE_EXAMS, exams);
}

function resultsKey(examId) {
  return `${RESULT_PREFIX}-${examId}`;
}

function readResults(examId) {
  return readJson(resultsKey(examId), []);
}

function writeResults(examId, results) {
  writeJson(resultsKey(examId), results);
}

function buildStudentLink(examId) {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("exam", examId);
  return url.toString();
}

function createDefaultForm() {
  return {
    title: "Group Scholarship Test",
    subject: "General Aptitude",
    scheduledAt: toDateTimeLocal(addMinutes(new Date(), 10)),
    durationMinutes: 60,
    questionCount: 50,
    optionCount: 4,
  };
}

function normalizeAnswerSource(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(/\r/g, "\n")
    .replace(/[|]/g, " ")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[\u2022\u00b7]/g, " ")
    .replace(/\b(?:QUESTION|QUES|QUE)\s*NO\.?\b/gi, "Q")
    .replace(/\bQ\s*NO\.?\b/gi, "Q")
    .replace(/\bANSWERS?\b/gi, "ANSWER")
    .replace(/\bOPTIONS?\b/gi, "OPTION")
    .replace(/[ \t]+/g, " ");
}

function recordAnswer(key, seen, questionNumber, answer) {
  const normalizedQuestion = Number(questionNumber);
  const normalizedAnswer = String(answer || "").trim().toUpperCase();

  if (
    normalizedQuestion >= 1 &&
    normalizedQuestion <= key.length &&
    OPTION_LABELS.includes(normalizedAnswer) &&
    !seen.has(normalizedQuestion)
  ) {
    key[normalizedQuestion - 1] = normalizedAnswer;
    seen.add(normalizedQuestion);
  }
}

function parseAnswerOnlyLines(text, questionCount, allowed) {
  const answerOnlyLines = [];
  const answerOnlyPattern = new RegExp(
    String.raw`^[\s,;:\-().\[\]]*[${allowed}](?:[\s,;:\-().\[\]]+[${allowed}])*[\s,;:\-().\[\]]*$`,
    "i",
  );
  const tokenPattern = new RegExp(String.raw`\b[${allowed}]\b`, "gi");

  for (const line of text.split("\n")) {
    if (!answerOnlyPattern.test(line)) continue;
    const tokens = line.match(tokenPattern) || [];
    answerOnlyLines.push(...tokens.map((token) => token.toUpperCase()));
  }

  return answerOnlyLines.length === questionCount ? answerOnlyLines : [];
}

function parseAnswerKey(text, questionCount, optionCount) {
  const allowed = OPTION_LABELS.slice(0, optionCount).join("");
  const key = Array.from({ length: questionCount }, () => "");
  const seen = new Set();
  const normalizedText = normalizeAnswerSource(text);

  const patterns = [
    new RegExp(
      String.raw`\b(?:q(?:uestion)?|ques|que|no)?\.?\s*(\d{1,3})\s*[\).:\-\]]+\s*(?:ans(?:wer)?|option|correct|key)?\.?\s*[:=\-]?\s*[\(\[]?([${allowed}])[\)\]]?\b`,
      "gi",
    ),
    new RegExp(
      String.raw`\b(?:q(?:uestion)?|ques|que|no)?\.?\s*(\d{1,3})\s+(?:ans(?:wer)?|option|correct|key)?\.?\s*[:=\-]?\s*[\(\[]?([${allowed}])[\)\]]?\b`,
      "gi",
    ),
    new RegExp(
      String.raw`\b(?:answer|ans|key)\s*(?:for)?\s*(?:q(?:uestion)?)?\.?\s*(\d{1,3})\s*(?:is|=|:|\-)?\s*[\(\[]?([${allowed}])[\)\]]?\b`,
      "gi",
    ),
    new RegExp(
      String.raw`\b(\d{1,3})\s*(?:=|->)\s*[\(\[]?([${allowed}])[\)\]]?\b`,
      "gi",
    ),
    new RegExp(
      String.raw`(?<!\d)(\d{1,3})\s*([${allowed}])(?=(?:\d{1,3}\s*[${allowed}])|[\s,;|/]|$)`,
      "gi",
    ),
  ];

  for (const pattern of patterns) {
    let match = pattern.exec(normalizedText);
    while (match) {
      recordAnswer(key, seen, match[1], match[2]);
      match = pattern.exec(normalizedText);
    }
  }

  if (seen.size < questionCount) {
    const sequentialAnswers = parseAnswerOnlyLines(
      normalizedText,
      questionCount,
      allowed,
    );
    sequentialAnswers.forEach((answer, index) => {
      recordAnswer(key, seen, index + 1, answer);
    });
  }

  const missing = key
    .map((answer, index) => (answer ? null : index + 1))
    .filter(Boolean);

  return {
    key,
    detected: key.filter(Boolean).length,
    missing,
  };
}

function createAnswerKeyText(answerKey) {
  return answerKey
    .map((answer, index) => `${index + 1}. ${answer || ""}`.trimEnd())
    .join("\n");
}

async function extractTextFromPdf(file) {
  const data = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const pages = [];

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    pages.push(content.items.map((item) => item.str).join(" "));
  }

  return pages.join("\n");
}

function getFileExtension(fileName) {
  const parts = String(fileName || "").toLowerCase().split(".");
  return parts.length > 1 ? parts.pop() : "";
}

function parseXmlDocument(xmlText, type = "application/xml") {
  return new DOMParser().parseFromString(xmlText, type);
}

function getXmlText(element, tagName) {
  return Array.from(element.getElementsByTagName(tagName))
    .map((node) => node.textContent || "")
    .join("");
}

function parseSharedStrings(xmlText) {
  const xml = parseXmlDocument(xmlText);
  return Array.from(xml.getElementsByTagName("si")).map((item) =>
    getXmlText(item, "t"),
  );
}

function getCellValue(cell, sharedStrings) {
  const type = cell.getAttribute("t");
  const value = cell.getElementsByTagName("v")[0]?.textContent || "";

  if (type === "s") {
    return sharedStrings[Number(value)] || "";
  }

  if (type === "inlineStr") {
    return getXmlText(cell, "t");
  }

  return value;
}

async function extractTextFromXlsx(file) {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const sharedStringsFile = zip.file("xl/sharedStrings.xml");
  const sharedStrings = sharedStringsFile
    ? parseSharedStrings(await sharedStringsFile.async("text"))
    : [];
  const sheetPaths = Object.keys(zip.files)
    .filter((path) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(path))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  const sheets = [];

  for (const path of sheetPaths) {
    const sheetXml = await zip.file(path).async("text");
    const xml = parseXmlDocument(sheetXml);
    const rows = Array.from(xml.getElementsByTagName("row")).map((row) =>
      Array.from(row.getElementsByTagName("c"))
        .map((cell) => getCellValue(cell, sharedStrings))
        .filter((value) => String(value).trim())
        .join("\t"),
    );

    sheets.push(rows.join("\n"));
  }

  return sheets.join("\n\n");
}

function extractTextFromHtmlTable(htmlText) {
  const document = parseXmlDocument(htmlText, "text/html");
  const rows = Array.from(document.querySelectorAll("tr")).map((row) =>
    Array.from(row.querySelectorAll("th,td"))
      .map((cell) => cell.textContent.trim())
      .filter(Boolean)
      .join("\t"),
  );

  return rows.filter(Boolean).join("\n") || document.body?.textContent || "";
}

async function extractTextFromLegacyExcel(file) {
  const text = await file.text();
  const printableLength = text.replace(/[^\x09\x0a\x0d\x20-\x7e]/g, "").length;
  const printableRatio = text.length ? printableLength / text.length : 0;

  if (/<table|<html|<tr|<td/i.test(text)) {
    return extractTextFromHtmlTable(text);
  }

  if (printableRatio > 0.75) {
    return text;
  }

  throw new Error("Save old .xls as .xlsx or CSV, then upload again.");
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(file);

    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not load image."));
    };
    image.src = url;
  });
}

function drawImageToCanvas(image, maxSide = 2200, minSide = 1200) {
  const longestSide = Math.max(image.naturalWidth, image.naturalHeight);
  const shortestSide = Math.min(image.naturalWidth, image.naturalHeight);
  const upscale = shortestSide < minSide ? minSide / shortestSide : 1;
  const downscale = longestSide > maxSide ? maxSide / longestSide : 1;
  const scale =
    longestSide > maxSide
      ? Math.max(0.25, downscale)
      : Math.min(2.2, Math.max(1, upscale));
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });

  canvas.width = width;
  canvas.height = height;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, width, height);

  return canvas;
}

function getOtsuThreshold(grayValues) {
  const histogram = new Array(256).fill(0);
  grayValues.forEach((value) => {
    histogram[value] += 1;
  });

  const total = grayValues.length;
  let sum = 0;
  for (let index = 0; index < 256; index += 1) {
    sum += index * histogram[index];
  }

  let backgroundWeight = 0;
  let backgroundSum = 0;
  let maxVariance = 0;
  let threshold = 160;

  for (let index = 0; index < 256; index += 1) {
    backgroundWeight += histogram[index];
    if (backgroundWeight === 0) continue;

    const foregroundWeight = total - backgroundWeight;
    if (foregroundWeight === 0) break;

    backgroundSum += index * histogram[index];
    const backgroundMean = backgroundSum / backgroundWeight;
    const foregroundMean = (sum - backgroundSum) / foregroundWeight;
    const variance =
      backgroundWeight *
      foregroundWeight *
      (backgroundMean - foregroundMean) *
      (backgroundMean - foregroundMean);

    if (variance > maxVariance) {
      maxVariance = variance;
      threshold = index;
    }
  }

  return Math.min(205, Math.max(95, threshold + 12));
}

function getBinaryImage(canvas) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  const gray = new Uint8Array(canvas.width * canvas.height);

  for (let index = 0; index < gray.length; index += 1) {
    const dataIndex = index * 4;
    const value =
      imageData.data[dataIndex] * 0.299 +
      imageData.data[dataIndex + 1] * 0.587 +
      imageData.data[dataIndex + 2] * 0.114;
    gray[index] = value;
  }

  const threshold = getOtsuThreshold(gray);
  const binary = new Uint8Array(gray.length);
  let darkCount = 0;

  for (let index = 0; index < gray.length; index += 1) {
    const isDark = gray[index] < threshold ? 1 : 0;
    binary[index] = isDark;
    darkCount += isDark;
  }

  return {
    binary,
    darkRatio: darkCount / gray.length,
    height: canvas.height,
    threshold,
    width: canvas.width,
  };
}

function preprocessCanvasForOcr(canvas) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  const gray = new Uint8Array(canvas.width * canvas.height);

  for (let index = 0; index < gray.length; index += 1) {
    const dataIndex = index * 4;
    gray[index] =
      imageData.data[dataIndex] * 0.299 +
      imageData.data[dataIndex + 1] * 0.587 +
      imageData.data[dataIndex + 2] * 0.114;
  }

  const threshold = getOtsuThreshold(gray);

  for (let index = 0; index < gray.length; index += 1) {
    const dataIndex = index * 4;
    const value = gray[index] < threshold ? 0 : 255;
    imageData.data[dataIndex] = value;
    imageData.data[dataIndex + 1] = value;
    imageData.data[dataIndex + 2] = value;
    imageData.data[dataIndex + 3] = 255;
  }

  context.putImageData(imageData, 0, 0);
  return canvas;
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("Could not prepare image for OCR."));
      }
    }, "image/png");
  });
}

async function prepareImageForOcr(file) {
  const image = await loadImageElement(file);
  const canvas = preprocessCanvasForOcr(drawImageToCanvas(image));
  return canvasToBlob(canvas);
}

function findBubbleCandidates({ binary, width, height }) {
  const visited = new Uint8Array(binary.length);
  const stack = [];
  const candidates = [];
  const minDimension = Math.min(width, height);
  const minSide = Math.max(8, minDimension * 0.008);
  const maxSide = Math.max(28, minDimension * 0.08);

  for (let start = 0; start < binary.length; start += 1) {
    if (!binary[start] || visited[start]) continue;

    visited[start] = 1;
    stack.push(start);

    let count = 0;
    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;

    while (stack.length) {
      const index = stack.pop();
      const x = index % width;
      const y = Math.floor(index / width);

      count += 1;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);

      const neighbors = [
        index - 1,
        index + 1,
        index - width,
        index + width,
      ];

      for (const next of neighbors) {
        if (
          next < 0 ||
          next >= binary.length ||
          visited[next] ||
          !binary[next]
        ) {
          continue;
        }

        const nextX = next % width;
        if (Math.abs(nextX - x) > 1 && Math.abs(next - index) === 1) continue;

        visited[next] = 1;
        stack.push(next);
      }
    }

    const boxWidth = maxX - minX + 1;
    const boxHeight = maxY - minY + 1;
    const aspect = boxWidth / boxHeight;
    const fillRatio = count / (boxWidth * boxHeight);

    if (
      boxWidth >= minSide &&
      boxHeight >= minSide &&
      boxWidth <= maxSide &&
      boxHeight <= maxSide &&
      aspect >= 0.62 &&
      aspect <= 1.55 &&
      fillRatio >= 0.08 &&
      fillRatio <= 0.9
    ) {
      candidates.push({
        area: count,
        height: boxHeight,
        width: boxWidth,
        x: (minX + maxX) / 2,
        y: (minY + maxY) / 2,
      });
    }
  }

  return candidates;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  if (!sorted.length) return 0;
  return sorted[Math.floor(sorted.length / 2)];
}

function groupBubbleRows(candidates) {
  const sorted = [...candidates].sort((left, right) => left.y - right.y);
  const typicalHeight = median(candidates.map((candidate) => candidate.height)) || 20;
  const tolerance = typicalHeight * 0.8;
  const rows = [];

  sorted.forEach((candidate) => {
    const row = rows.find((item) => Math.abs(item.centerY - candidate.y) <= tolerance);
    if (row) {
      row.items.push(candidate);
      row.centerY =
        row.items.reduce((sum, item) => sum + item.y, 0) / row.items.length;
    } else {
      rows.push({ centerY: candidate.y, items: [candidate] });
    }
  });

  return rows
    .map((row) => row.items.sort((left, right) => left.x - right.x))
    .filter((row) => row.length >= 3)
    .sort((left, right) => left[0].y - right[0].y);
}

function splitBubbleQuestionGroups(row, optionCount) {
  const gaps = [];
  for (let index = 1; index < row.length; index += 1) {
    gaps.push(row[index].x - row[index - 1].x);
  }

  const closeGap = median(gaps.filter((gap) => gap > 0)) || 1;
  const groups = [];
  let current = [row[0]];

  for (let index = 1; index < row.length; index += 1) {
    const gap = row[index].x - row[index - 1].x;
    if (gap > closeGap * 2.15) {
      groups.push(current);
      current = [row[index]];
    } else {
      current.push(row[index]);
    }
  }
  groups.push(current);

  return groups
    .filter((group) => group.length >= optionCount)
    .map((group) => group.slice(-optionCount));
}

function getBubbleDarkDensity(binaryImage, candidate) {
  const { binary, width, height } = binaryImage;
  const radius = Math.max(candidate.width, candidate.height) * 0.56;
  const radiusSquared = radius * radius;
  const minX = Math.max(0, Math.floor(candidate.x - radius));
  const maxX = Math.min(width - 1, Math.ceil(candidate.x + radius));
  const minY = Math.max(0, Math.floor(candidate.y - radius));
  const maxY = Math.min(height - 1, Math.ceil(candidate.y + radius));
  let dark = 0;
  let total = 0;

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - candidate.x;
      const dy = y - candidate.y;
      if (dx * dx + dy * dy > radiusSquared) continue;
      total += 1;
      dark += binary[y * width + x];
    }
  }

  return total ? dark / total : 0;
}

function detectOmrAnswersFromCanvas(canvas, questionCount, optionCount) {
  const binaryImage = getBinaryImage(canvas);
  if (binaryImage.darkRatio > 0.45) return null;

  const candidates = findBubbleCandidates(binaryImage);
  const rows = groupBubbleRows(candidates);
  const key = Array.from({ length: questionCount }, () => "");
  let questionIndex = 0;

  for (const row of rows) {
    const questionGroups = splitBubbleQuestionGroups(row, optionCount);
    for (const group of questionGroups) {
      if (questionIndex >= questionCount) break;

      const densities = group.map((candidate, optionIndex) => ({
        density: getBubbleDarkDensity(binaryImage, candidate),
        option: OPTION_LABELS[optionIndex],
      }));
      const sorted = [...densities].sort((left, right) => right.density - left.density);
      const best = sorted[0];
      const second = sorted[1]?.density || 0;

      if (best && best.density >= 0.32 && best.density - second >= 0.07) {
        key[questionIndex] = best.option;
      }

      questionIndex += 1;
    }
  }

  const detected = key.filter(Boolean).length;
  if (detected < Math.max(3, Math.ceil(questionCount * 0.25))) return null;

  return createAnswerKeyText(key);
}

async function detectOmrAnswersFromImage(file, questionCount, optionCount) {
  const image = await loadImageElement(file);
  const canvas = drawImageToCanvas(image, 1800, 900);
  return detectOmrAnswersFromCanvas(canvas, questionCount, optionCount);
}

async function createOcrWorker(onProgress) {
  const worker = await createWorker("eng", 1, {
    corePath: TESSERACT_CORE_PATH,
    gzip: true,
    langPath: TESSERACT_LANG_PATH,
    workerPath: tesseractWorkerPath,
    logger: (message) => {
      if (!message?.status || typeof message.progress !== "number") return;
      onProgress(
        `${message.status}: ${Math.round(message.progress * 100)}%`,
      );
    },
  });

  await worker.setParameters({
    preserve_interword_spaces: "1",
    tessedit_char_whitelist:
      "0123456789ABCDEabcdeQqNnOoAaSsWwEeRrTtIiKkYy.:,;-=()[] ",
    tessedit_pageseg_mode: PSM.SPARSE_TEXT,
  });

  return worker;
}

async function extractTextFromImage(file, worker) {
  const preparedImage = await prepareImageForOcr(file);
  const {
    data: { text },
  } = await worker.recognize(preparedImage);
  return text || "";
}

async function extractTextFromSolutionFile(
  file,
  getOcrWorker,
  questionCount,
  optionCount,
) {
  const extension = getFileExtension(file.name);

  if (file.type === "application/pdf" || extension === "pdf") {
    return extractTextFromPdf(file);
  }

  if (file.type.startsWith("image/") || IMAGE_EXTENSIONS.has(extension)) {
    let bubbleText = "";

    try {
      bubbleText =
        (await detectOmrAnswersFromImage(file, questionCount, optionCount)) || "";
    } catch {
      bubbleText = "";
    }

    const bubbleKey = bubbleText
      ? parseAnswerKey(bubbleText, questionCount, optionCount)
      : null;

    if (bubbleKey?.detected === questionCount) {
      return bubbleText;
    }

    let ocrText = "";
    try {
      ocrText = await extractTextFromImage(file, await getOcrWorker());
    } catch (error) {
      if (bubbleText) return bubbleText;
      throw error;
    }

    return [bubbleText, ocrText].filter(Boolean).join("\n\n");
  }

  if (extension === "xlsx") {
    return extractTextFromXlsx(file);
  }

  if (extension === "xls") {
    return extractTextFromLegacyExcel(file);
  }

  if (TEXT_EXTENSIONS.has(extension) || file.type.startsWith("text/")) {
    return file.text();
  }

  throw new Error("Unsupported file type.");
}

async function extractTextFromSolutionFiles(
  files,
  questionCount,
  optionCount,
  onProgress,
) {
  const imported = [];
  const errors = [];
  let ocrWorker = null;

  async function getOcrWorker() {
    if (!ocrWorker) {
      onProgress("Preparing image OCR...");
      ocrWorker = await createOcrWorker(onProgress);
    }
    return ocrWorker;
  }

  try {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      onProgress(`Reading ${index + 1}/${files.length}: ${file.name}`);

      try {
        const text = await extractTextFromSolutionFile(
          file,
          getOcrWorker,
          questionCount,
          optionCount,
        );
        if (text.trim()) {
          imported.push(`File: ${file.name}\n${text}`);
        } else {
          errors.push(`${file.name}: no readable text found`);
        }
      } catch (error) {
        errors.push(`${file.name}: ${error.message}`);
      }
    }
  } finally {
    if (ocrWorker) {
      await ocrWorker.terminate();
    }
  }

  return {
    text: imported.join("\n\n"),
    importedCount: imported.length,
    errors,
  };
}

function getExamWindow(exam) {
  const startMs = new Date(exam.scheduledAt).getTime();
  const endMs = startMs + Number(exam.durationMinutes) * 60 * 1000;
  return { startMs, endMs };
}

function getExamStatus(exam, now = Date.now()) {
  const { startMs, endMs } = getExamWindow(exam);
  if (now < startMs) return "upcoming";
  if (now > endMs) return "closed";
  return "live";
}

function scoreAnswers(exam, answers) {
  let correct = 0;
  let wrong = 0;
  let unanswered = 0;

  exam.answerKey.forEach((rightAnswer, index) => {
    const selected = answers[index];
    if (!selected) {
      unanswered += 1;
    } else if (selected === rightAnswer) {
      correct += 1;
    } else {
      wrong += 1;
    }
  });

  const total = exam.answerKey.length;
  const percentage = total ? Math.round((correct / total) * 10000) / 100 : 0;

  return {
    correct,
    wrong,
    unanswered,
    score: correct,
    total,
    percentage,
  };
}

function App() {
  const [exams, setExams] = useState(() => readExams());
  const studentExamId = new URLSearchParams(window.location.search).get("exam");

  useEffect(() => {
    writeExams(exams);
  }, [exams]);

  if (studentExamId) {
    return <StudentExperience examId={studentExamId} exams={exams} />;
  }

  return <AdminDashboard exams={exams} setExams={setExams} />;
}

function AdminDashboard({ exams, setExams }) {
  const [view, setView] = useState("create");
  const [form, setForm] = useState(() => createDefaultForm());
  const [solutionText, setSolutionText] = useState("");
  const [generatedExamId, setGeneratedExamId] = useState("");
  const [copyState, setCopyState] = useState("");
  const [importState, setImportState] = useState("");
  const [resultsTick, setResultsTick] = useState(0);

  const parsed = useMemo(
    () =>
      parseAnswerKey(
        solutionText,
        Number(form.questionCount),
        Number(form.optionCount),
      ),
    [form.optionCount, form.questionCount, solutionText],
  );

  const canGenerate =
    form.title.trim() &&
    form.scheduledAt &&
    Number(form.durationMinutes) > 0 &&
    Number(form.questionCount) > 0 &&
    parsed.detected === Number(form.questionCount);

  const generatedLink = generatedExamId ? buildStudentLink(generatedExamId) : "";

  function updateForm(field, value) {
    setForm((current) => ({ ...current, [field]: value }));
  }

  async function copyLink(link) {
    try {
      await navigator.clipboard.writeText(link);
      setCopyState("Link copied");
    } catch {
      setCopyState("Copy failed");
    }
    window.setTimeout(() => setCopyState(""), 1800);
  }

  async function handleSolutionUpload(event) {
    const files = Array.from(event.target.files || []);
    if (files.length === 0) return;

    setImportState(`Reading ${files.length} file${files.length > 1 ? "s" : ""}...`);
    try {
      const { text, importedCount, errors } = await extractTextFromSolutionFiles(
        files,
        Number(form.questionCount),
        Number(form.optionCount),
        setImportState,
      );
      const importedKey = parseAnswerKey(
        text,
        Number(form.questionCount),
        Number(form.optionCount),
      );

      setSolutionText(
        importedKey.detected > 0 ? createAnswerKeyText(importedKey.key) : text,
      );
      setImportState(
        `Imported ${importedCount}/${files.length}; detected ${importedKey.detected} answers${
          errors.length ? `; ${errors.length} file issue` : ""
        }`,
      );
    } catch {
      setImportState("Could not read these files");
    } finally {
      event.target.value = "";
    }
  }

  function handleGenerate() {
    if (!canGenerate) return;

    const exam = {
      id: crypto.randomUUID(),
      title: form.title.trim(),
      subject: form.subject.trim(),
      scheduledAt: form.scheduledAt,
      durationMinutes: Number(form.durationMinutes),
      questionCount: Number(form.questionCount),
      optionCount: Number(form.optionCount),
      answerKey: parsed.key,
      createdAt: new Date().toISOString(),
    };

    setExams((current) => [exam, ...current]);
    setGeneratedExamId(exam.id);
    setView("exams");
  }

  return (
    <div className="appShell">
      <header className="appHeader">
        <div>
          <p className="eyebrow">Admin Panel</p>
          <h1>OMR Exam Manager</h1>
        </div>
        <div className="segmented" role="tablist" aria-label="Admin views">
          <button
            className={view === "create" ? "active" : ""}
            onClick={() => setView("create")}
          >
            <FileText size={16} />
            Create
          </button>
          <button
            className={view === "exams" ? "active" : ""}
            onClick={() => setView("exams")}
          >
            <LinkIcon size={16} />
            Links
          </button>
          <button
            className={view === "results" ? "active" : ""}
            onClick={() => setView("results")}
          >
            <BarChart3 size={16} />
            Results
          </button>
        </div>
      </header>

      {view === "create" && (
        <CreateExamView
          form={form}
          parsed={parsed}
          solutionText={solutionText}
          importState={importState}
          canGenerate={canGenerate}
          updateForm={updateForm}
          setSolutionText={setSolutionText}
          handleSolutionUpload={handleSolutionUpload}
          handleGenerate={handleGenerate}
        />
      )}

      {view === "exams" && (
        <ExamLinksView
          exams={exams}
          generatedLink={generatedLink}
          generatedExamId={generatedExamId}
          copyState={copyState}
          copyLink={copyLink}
        />
      )}

      {view === "results" && (
        <ResultsView
          exams={exams}
          resultsTick={resultsTick}
          refreshResults={() => setResultsTick((value) => value + 1)}
        />
      )}
    </div>
  );
}

function CreateExamView({
  form,
  parsed,
  solutionText,
  importState,
  canGenerate,
  updateForm,
  setSolutionText,
  handleSolutionUpload,
  handleGenerate,
}) {
  const missingPreview = parsed.missing.slice(0, 10).join(", ");

  return (
    <main className="workspace twoColumn">
      <section className="panel">
        <div className="panelTitle">
          <ClipboardList size={20} />
          <h2>Exam Setup</h2>
        </div>

        <div className="formGrid">
          <label>
            Exam title
            <input
              value={form.title}
              onChange={(event) => updateForm("title", event.target.value)}
            />
          </label>
          <label>
            Subject
            <input
              value={form.subject}
              onChange={(event) => updateForm("subject", event.target.value)}
            />
          </label>
          <label>
            Start date and time
            <input
              type="datetime-local"
              value={form.scheduledAt}
              onChange={(event) => updateForm("scheduledAt", event.target.value)}
            />
          </label>
          <label>
            Duration
            <div className="inputWithUnit">
              <input
                type="number"
                min="1"
                value={form.durationMinutes}
                onChange={(event) =>
                  updateForm("durationMinutes", event.target.value)
                }
              />
              <span>min</span>
            </div>
          </label>
          <label>
            Questions
            <input
              type="number"
              min="1"
              max="200"
              value={form.questionCount}
              onChange={(event) => updateForm("questionCount", event.target.value)}
            />
          </label>
          <label>
            Options
            <select
              value={form.optionCount}
              onChange={(event) => updateForm("optionCount", event.target.value)}
            >
              <option value="4">A-D</option>
              <option value="5">A-E</option>
            </select>
          </label>
        </div>

        <div className="solutionHeader">
          <div>
            <p className="sectionLabel">Solution Source</p>
            <p className="muted">PDF, image, Excel, CSV, or text answer key.</p>
          </div>
          <label className="fileButton">
            <Upload size={16} />
            Upload Key
            <input
              type="file"
              accept={SOLUTION_ACCEPT}
              multiple
              onChange={handleSolutionUpload}
            />
          </label>
        </div>

        <textarea
          className="solutionBox"
          value={solutionText}
          onChange={(event) => setSolutionText(event.target.value)}
          placeholder={"1. A\n2. C\n3. B\n4. D"}
        />

        <div className="keyStatus">
          <span className={parsed.detected === Number(form.questionCount) ? "good" : "warn"}>
            {parsed.detected}/{form.questionCount} answers detected
          </span>
          {parsed.missing.length > 0 && (
            <span>Missing: {missingPreview}{parsed.missing.length > 10 ? "..." : ""}</span>
          )}
          {importState && <span>{importState}</span>}
        </div>

        <button className="primaryButton" disabled={!canGenerate} onClick={handleGenerate}>
          <LinkIcon size={18} />
          Generate OMR Link
        </button>
      </section>

      <section className="panel previewPanel">
        <div className="panelTitle">
          <FileText size={20} />
          <h2>OMR Preview</h2>
        </div>
        <OMRPreview form={form} answerKey={parsed.key} />
      </section>
    </main>
  );
}

function ExamLinksView({ exams, generatedLink, generatedExamId, copyState, copyLink }) {
  return (
    <main className="workspace">
      {generatedLink && (
        <section className="panel generatedPanel">
          <div>
            <p className="sectionLabel">Generated Link</p>
            <a href={generatedLink} target="_blank" rel="noreferrer">
              {generatedLink}
            </a>
          </div>
          <button onClick={() => copyLink(generatedLink)}>
            <Copy size={16} />
            {copyState || "Copy"}
          </button>
        </section>
      )}

      <section className="panel">
        <div className="panelTitle">
          <CalendarClock size={20} />
          <h2>Exam Links</h2>
        </div>

        {exams.length === 0 ? (
          <EmptyState text="No exams generated yet." />
        ) : (
          <div className="tableWrap">
            <table>
              <thead>
                <tr>
                  <th>Exam</th>
                  <th>Start</th>
                  <th>Duration</th>
                  <th>Status</th>
                  <th>Students</th>
                  <th>Link</th>
                </tr>
              </thead>
              <tbody>
                {exams.map((exam) => {
                  const link = buildStudentLink(exam.id);
                  const status = getExamStatus(exam);
                  const results = readResults(exam.id);
                  return (
                    <tr key={exam.id} className={generatedExamId === exam.id ? "highlight" : ""}>
                      <td>
                        <strong>{exam.title}</strong>
                        <span>{exam.subject || "Untitled subject"}</span>
                      </td>
                      <td>{formatDateTime(exam.scheduledAt)}</td>
                      <td>{exam.durationMinutes} min</td>
                      <td>
                        <StatusPill status={status} />
                      </td>
                      <td>{results.length}</td>
                      <td>
                        <div className="rowActions">
                          <a href={link} target="_blank" rel="noreferrer" className="iconButton">
                            <LinkIcon size={16} />
                          </a>
                          <button className="iconButton" onClick={() => copyLink(link)}>
                            <Copy size={16} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}

function ResultsView({ exams, resultsTick, refreshResults }) {
  const [selectedExamId, setSelectedExamId] = useState(exams[0]?.id || "");
  const selectedExam = exams.find((exam) => exam.id === selectedExamId) || exams[0];

  useEffect(() => {
    if (!selectedExamId && exams[0]?.id) {
      setSelectedExamId(exams[0].id);
    }
  }, [exams, selectedExamId]);

  const results = useMemo(
    () => (selectedExam ? readResults(selectedExam.id) : []),
    [selectedExam, resultsTick],
  );

  const average =
    results.length === 0
      ? 0
      : Math.round(
          (results.reduce((sum, result) => sum + result.percentage, 0) / results.length) *
            100,
        ) / 100;

  const topScore = results.reduce(
    (best, result) => Math.max(best, result.percentage),
    0,
  );

  return (
    <main className="workspace">
      <section className="statsGrid">
        <MetricCard icon={<Users size={20} />} label="Students" value={results.length} />
        <MetricCard icon={<BarChart3 size={20} />} label="Average" value={`${average}%`} />
        <MetricCard icon={<CheckCircle2 size={20} />} label="Top Score" value={`${topScore}%`} />
      </section>

      <section className="panel">
        <div className="resultsHeader">
          <div className="panelTitle">
            <BarChart3 size={20} />
            <h2>Student Results</h2>
          </div>
          <div className="resultTools">
            <select
              value={selectedExam?.id || ""}
              onChange={(event) => setSelectedExamId(event.target.value)}
            >
              {exams.map((exam) => (
                <option key={exam.id} value={exam.id}>
                  {exam.title}
                </option>
              ))}
            </select>
            <button onClick={refreshResults}>
              <RefreshCw size={16} />
              Refresh
            </button>
          </div>
        </div>

        {!selectedExam ? (
          <EmptyState text="Generate an exam to see results." />
        ) : results.length === 0 ? (
          <EmptyState text="No student submissions yet." />
        ) : (
          <div className="tableWrap">
            <table>
              <thead>
                <tr>
                  <th>Student</th>
                  <th>Roll No.</th>
                  <th>Submitted</th>
                  <th>Score</th>
                  <th>Correct</th>
                  <th>Wrong</th>
                  <th>Unanswered</th>
                </tr>
              </thead>
              <tbody>
                {results.map((result) => (
                  <tr key={result.id}>
                    <td>
                      <strong>{result.studentName}</strong>
                    </td>
                    <td>{result.rollNumber}</td>
                    <td>{formatDateTime(result.submittedAt)}</td>
                    <td>
                      <strong>{result.score}/{result.total}</strong>
                      <span>{result.percentage}%</span>
                    </td>
                    <td>{result.correct}</td>
                    <td>{result.wrong}</td>
                    <td>{result.unanswered}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}

function StudentExperience({ examId, exams }) {
  const exam = exams.find((item) => item.id === examId);
  const [now, setNow] = useState(Date.now());
  const [studentName, setStudentName] = useState("");
  const [rollNumber, setRollNumber] = useState("");
  const [answers, setAnswers] = useState(() =>
    exam ? Array.from({ length: exam.questionCount }, () => "") : [],
  );
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (exam) {
      setAnswers(Array.from({ length: exam.questionCount }, () => ""));
    }
  }, [exam]);

  if (!exam) {
    return (
      <StudentShell>
        <StudentNotice title="Exam link not found" text="Please check the OMR link." />
      </StudentShell>
    );
  }

  const { startMs, endMs } = getExamWindow(exam);

  if (now < startMs) {
    return (
      <StudentShell>
        <StudentNotice
          title="OMR sheet is locked"
          text={`Opens at ${formatDateTime(exam.scheduledAt)}`}
          timer={formatClock(startMs - now)}
        />
      </StudentShell>
    );
  }

  if (now > endMs && !submitted) {
    return (
      <StudentShell>
        <StudentNotice title="Exam time is over" text="This OMR link is closed." />
      </StudentShell>
    );
  }

  function chooseAnswer(index, option) {
    setAnswers((current) =>
      current.map((answer, answerIndex) => (answerIndex === index ? option : answer)),
    );
  }

  function handleSubmit(event) {
    event.preventDefault();
    if (!studentName.trim() || !rollNumber.trim()) {
      setError("Name and roll number are required.");
      return;
    }

    if (Date.now() > endMs) {
      setError("Exam time is over.");
      return;
    }

    const result = {
      id: crypto.randomUUID(),
      studentName: studentName.trim(),
      rollNumber: rollNumber.trim(),
      answers,
      submittedAt: new Date().toISOString(),
      ...scoreAnswers(exam, answers),
    };

    const existing = readResults(exam.id);
    const normalizedRoll = result.rollNumber.toLowerCase();
    const withoutDuplicate = existing.filter(
      (item) => item.rollNumber.toLowerCase() !== normalizedRoll,
    );
    writeResults(exam.id, [result, ...withoutDuplicate]);
    setSubmitted(true);
    setError("");
  }

  if (submitted) {
    return (
      <StudentShell>
        <div className="omrSheet submittedSheet">
          <CheckCircle2 size={36} />
          <h1>Response submitted</h1>
          <p>{exam.title}</p>
          <div className="submittedMeta">
            <span>{studentName}</span>
            <span>{rollNumber}</span>
          </div>
        </div>
      </StudentShell>
    );
  }

  return (
    <StudentShell>
      <form className="omrSheet" onSubmit={handleSubmit}>
        <div className="scanMarks" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </div>

        <div className="sheetTop officialHeader">
          <div className="sheetBrand">
            <span className="sheetSeal">OMR</span>
            <div>
              <p className="sheetLabel">Optical Mark Response Sheet</p>
              <h1>{exam.title}</h1>
              <p>{exam.subject}</p>
            </div>
          </div>
          <div className="timerBox">
            <TimerReset size={18} />
            <span>Time Left</span>
            <strong>{formatClock(endMs - now)}</strong>
          </div>
        </div>

        <div className="sheetMetaStrip">
          <span>
            Exam ID <strong>{exam.id.slice(0, 8).toUpperCase()}</strong>
          </span>
          <span>
            Start <strong>{formatDateTime(exam.scheduledAt)}</strong>
          </span>
          <span>
            Duration <strong>{exam.durationMinutes} min</strong>
          </span>
          <span>
            Questions <strong>{exam.questionCount}</strong>
          </span>
        </div>

        <div className="studentInfo">
          <label>
            Student name
            <input
              value={studentName}
              onChange={(event) => setStudentName(event.target.value)}
            />
          </label>
          <label>
            Roll number
            <input
              value={rollNumber}
              onChange={(event) => setRollNumber(event.target.value)}
            />
          </label>
        </div>

        <div className="answerAreaHeader">
          <span>Answer Responses</span>
          <span>{exam.optionCount} options per question</span>
        </div>

        <QuestionGrid
          questionCount={exam.questionCount}
          optionCount={exam.optionCount}
          answers={answers}
          onChoose={chooseAnswer}
        />

        <div className="sheetFooter">
          {error && <p className="formError">{error}</p>}
          <button className="primaryButton" type="submit">
            <CheckCircle2 size={18} />
            Submit OMR
          </button>
        </div>
      </form>
    </StudentShell>
  );
}

function StudentShell({ children }) {
  return <div className="studentPage">{children}</div>;
}

function StudentNotice({ title, text, timer }) {
  return (
    <div className="studentNotice">
      <ClockIcon />
      <h1>{title}</h1>
      <p>{text}</p>
      {timer && <strong>{timer}</strong>}
    </div>
  );
}

function ClockIcon() {
  return (
    <span className="noticeIcon">
      <CalendarClock size={34} />
    </span>
  );
}

function QuestionGrid({ questionCount, optionCount, answers, onChoose, readonly = false }) {
  const options = OPTION_LABELS.slice(0, optionCount);

  return (
    <div className={`questionGrid ${readonly ? "readonlyGrid" : ""}`}>
      {Array.from({ length: questionCount }, (_, index) => (
        <div className="questionRow" key={index}>
          <span className="questionNumber">{index + 1}</span>
          <div
            className="bubbleGroup"
            style={{ gridTemplateColumns: `repeat(${optionCount}, 30px)` }}
          >
            {options.map((option) => {
              const selected = answers[index] === option;
              return (
                <button
                  type="button"
                  key={option}
                  className={`bubble ${selected ? "selected" : ""}`}
                  onClick={() => !readonly && onChoose?.(index, option)}
                  disabled={readonly}
                  aria-label={`Question ${index + 1} option ${option}`}
                >
                  {option}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function OMRPreview({ form, answerKey }) {
  const questionCount = Math.min(Number(form.questionCount) || 0, 30);
  return (
    <div className="previewSheet">
      <div className="scanMarks" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </div>

      <div className="sheetTop officialHeader compact">
        <div className="sheetBrand">
          <span className="sheetSeal">OMR</span>
          <div>
            <p className="sheetLabel">Generated Answer Sheet</p>
            <h1>{form.title || "Untitled Exam"}</h1>
            <p>{form.subject || "Subject"} - {formatDateTime(form.scheduledAt)}</p>
          </div>
        </div>
      </div>

      <div className="sheetMetaStrip">
        <span>
          Duration <strong>{form.durationMinutes} min</strong>
        </span>
        <span>
          Questions <strong>{form.questionCount}</strong>
        </span>
        <span>
          Options <strong>A-{OPTION_LABELS[Number(form.optionCount) - 1]}</strong>
        </span>
      </div>

      <div className="answerAreaHeader">
        <span>Answer Key Preview</span>
        <span>First {questionCount} rows</span>
      </div>

      <QuestionGrid
        questionCount={questionCount}
        optionCount={Number(form.optionCount)}
        answers={answerKey}
        readonly
      />
      {Number(form.questionCount) > questionCount && (
        <p className="previewNote">Preview showing first {questionCount} questions.</p>
      )}
    </div>
  );
}

function StatusPill({ status }) {
  return <span className={`statusPill ${status}`}>{status}</span>;
}

function MetricCard({ icon, label, value }) {
  return (
    <div className="metricCard">
      {icon}
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function EmptyState({ text }) {
  return <div className="emptyState">{text}</div>;
}

export default App;
