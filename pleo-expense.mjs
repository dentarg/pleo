#!/usr/bin/env node

import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {readdir, readFile, stat, writeFile} from "node:fs/promises";
import {basename, dirname, extname, join} from "node:path";
import process from "node:process";
import {fileURLToPath, pathToFileURL} from "node:url";

import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import puppeteer from "puppeteer-core";

const require = createRequire(import.meta.url);
const isoCountries = require("i18n-iso-countries");
isoCountries.registerLocale(require("i18n-iso-countries/langs/en.json"));

const PLEO_APP_URL = "https://app.pleo.io/expenses";
const STANDARD_FONT_DATA_URL = fileURLToPath(
  new URL("node_modules/pdfjs-dist/standard_fonts/", import.meta.url),
);
const RECEIPT_MIME_TYPES = new Map([
  [".pdf", "application/pdf"],
  [".png", "image/png"],
]);
const RECEIPT_FILENAME_PATTERN =
  /^((20\d{2}-\d{2}-\d{2})_(.+)_([\d]+(?:[.,]\d+)?)_([A-Z]{3})_([^_]+)_([^_]*)_([A-Z]{2})(?:_attendees=([a-z0-9-]+(?:\+[a-z0-9-]+)*))?)(?:_(.+))?\.(?:pdf|png)$/i;

export function receiptMimeType(path) {
  return RECEIPT_MIME_TYPES.get(extname(path).toLocaleLowerCase("en")) ?? null;
}

export function normalizeNote(note) {
  return note ?? "";
}

const TOKEN_STOP_WORDS = new Set([
  "2024",
  "2025",
  "2026",
  "and",
  "apr",
  "aug",
  "dec",
  "feb",
  "for",
  "in",
  "jan",
  "jul",
  "jun",
  "mar",
  "may",
  "nov",
  "oct",
  "of",
  "sep",
  "the",
]);

function usage() {
  return `Usage:
  ./pleo attendees [--json]
  ./pleo categories [--json]
  ./pleo countries [--json]
  ./pleo projects [--json]
  ./pleo recent [--limit NUMBER] [--json]
  ./pleo expense RECEIPT [SUPPORTING ...] [options]
  ./pleo expense DIRECTORY [options]

Recent options:
  --limit NUMBER        Number of expenses to show (default: 10, maximum: 100)
  --json                Print machine-readable output

Expense options:
  --attendee TOKEN      Add an attendee (repeat for multiple people)
  --amount NUMBER       Override the extracted amount
  --category TOKEN      Override the filename category
  --country CODE        Override the filename country
  --currency CODE       Override the extracted currency
  --date YYYY-MM-DD     Override the extracted receipt date
  --merchant NAME       Override the extracted merchant
  --note TEXT           Add an expense note
  --project TOKEN       Override the filename project
  --json                Print machine-readable output
  --submit              Create the expense; otherwise perform a dry run
  --help                Show this help

Receipt filename:
  YYYY-MM-DD_MERCHANT_AMOUNT_CURRENCY_CATEGORY_PROJECT_COUNTRY[_attendees=TOKEN+TOKEN][_COMMENT].{pdf,png}
  Use CATEGORY__COUNTRY when the expense has no project.
  Join attendee tokens with +; --attendee overrides filename attendees.

Supporting filename:
  YYYY-MM-DD_MERCHANT_AMOUNT_CURRENCY_CATEGORY_PROJECT_COUNTRY[_attendees=TOKEN+TOKEN][_COMMENT]_N.{pdf,png}

Directory output:
  pleo-expenses.csv

Example:
  2026-01-15_Example_Transit_42_EUR_category-token_project-token_DE.pdf
`;
}

export function parseArgs(argv) {
  const options = {
    submit: false,
  };
  const args = [...argv];

  if (["attendees", "categories", "countries", "projects", "recent"].includes(args[0])) {
    options.command = args.shift();
  } else if (args[0] === "expense") {
    options.command = args.shift();
  } else if (args[0] === "--help" || args.length === 0) {
    options.help = true;
    options.command = "help";
  } else {
    throw new Error(`Unknown command: ${args[0]}`);
  }

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];

    if (argument === "--submit") {
      options.submit = true;
      continue;
    }

    if (argument === "--json") {
      options.json = true;
      continue;
    }

    if (argument === "--help") {
      options.help = true;
      continue;
    }

    if (!argument.startsWith("--")) {
      if (options.command === "expense") {
        options.receipts ??= [];
        options.receipts.push(argument);
        continue;
      }

      throw new Error(`Unexpected argument: ${argument}`);
    }

    const name = argument.slice(2);
    const value = args[index + 1];

    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${argument}`);
    }

    if (name === "attendee") {
      if (options.command !== "expense") {
        throw new Error("--attendee is only supported for expenses");
      }
      options.attendees ??= [];
      options.attendees.push(value);
    } else {
      options[name] = value;
    }
    index += 1;
  }

  return options;
}

export function parseRecentLimit(value = "10") {
  const limit = Number(value);

  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error("Recent limit must be a positive integer");
  }

  if (limit > 100) {
    throw new Error("Recent limit cannot exceed 100");
  }

  return limit;
}

export function normalizeMinorMoney(money) {
  const fractionDigits = new Intl.NumberFormat("en-US", {
    currency: money.currency,
    style: "currency",
  }).resolvedOptions().maximumFractionDigits;

  return {
    amount: money.value / (10 ** fractionDigits),
    currency: money.currency,
  };
}

export function normalizeRecentExpense(expense) {
  const money = expense.bill ?? expense.amount ?? {};
  const amount = typeof money === "number" ? money : money.value;
  const expenseType = expense.expenseViewType ?? expense.family;
  const isReimbursement = expense.expenseViewType === "reimbursement"
    || expense.family === "REIMBURSEMENT";
  const performed = expense.performed
    ?? expense.performedAt
    ?? expense.createdAt
    ?? "";

  return {
    amount: Number.isFinite(Number(amount)) ? Math.abs(Number(amount)) : null,
    currency: money.currency ?? expense.currency ?? null,
    date: String(performed).slice(0, 10),
    expenseId: expense.expenseId ?? expense.id,
    id: expense.id ?? expense.expenseId,
    merchant: expense.merchantName
      ?? expense.supplierName
      ?? (expenseType ? humanizeStatus(expenseType) : "Unknown"),
    receiptStatus: isReimbursement
      ? "NOT_APPLICABLE"
      : (expense.missingReceipts ? "MISSING" : "UPLOADED"),
    reviewStatus: expense.reviewStatus ?? "UNKNOWN",
    status: expense.status ?? expense.exportStatus ?? "UNKNOWN",
  };
}

export function summarizeRecentExpenses(expenses) {
  const totals = new Map();

  for (const expense of expenses) {
    const key = `${expense.reviewStatus}\0${expense.currency ?? "UNKNOWN"}`;
    const total = totals.get(key) ?? {
      amount: 0,
      currency: expense.currency ?? "UNKNOWN",
      expenseCount: 0,
      receiptCount: 0,
      status: expense.reviewStatus,
    };

    total.amount += expense.amount ?? 0;
    total.expenseCount += 1;
    total.receiptCount += expense.receiptStatus === "UPLOADED" ? 1 : 0;
    totals.set(key, total);
  }

  return [...totals.values()];
}

function matchReceiptFilename(filename) {
  const name = filename?.split(/[\\/]/).pop();
  const match = name?.match(RECEIPT_FILENAME_PATTERN);

  // Do not silently turn malformed attendee metadata into an expense note.
  if (!match || /^attendees=/i.test(match[10] ?? "")) {
    return null;
  }

  return match;
}

export function parseReceiptFilename(filename) {
  const match = matchReceiptFilename(filename);

  if (!match) {
    return null;
  }

  return {
    amount: Number(match[4].replace(",", ".")),
    category: match[6],
    country: match[8].toUpperCase(),
    currency: match[5].toUpperCase(),
    date: match[2],
    merchant: match[3].replaceAll("_", " "),
    ...(match[9] ? {attendees: match[9].toLowerCase().split("+")} : {}),
    ...(match[10] ? {note: match[10].replaceAll("_", " ")} : {}),
    project: match[7] || null,
  };
}

function receiptIdentity(filename) {
  return matchReceiptFilename(filename)?.[1] ?? null;
}

export async function discoverReceiptGroups(directory) {
  const entries = await readdir(directory, {withFileTypes: true});
  const filenames = entries
    .filter((entry) => (
      (entry.isFile() || entry.isSymbolicLink())
      && receiptMimeType(entry.name)
    ))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, "en", {numeric: true}));
  const primaryByStem = new Map();
  const supportingByStem = new Map();
  const invalid = [];

  for (const filename of filenames) {
    const extension = extname(filename);
    const stem = filename.slice(0, -extension.length);
    const supportingMatch = stem.match(/^(.*)_(\d+)$/);
    const primaryCandidate = supportingMatch
      ? `${supportingMatch[1]}${extension}`
      : null;
    const supportingIdentity = receiptIdentity(primaryCandidate);

    if (
      supportingMatch
      && Number(supportingMatch[2]) >= 2
      && supportingIdentity
    ) {
      const supportingStem = supportingMatch[1];
      const supporting = supportingByStem.get(supportingStem) ?? [];
      supporting.push({filename, number: Number(supportingMatch[2])});
      supportingByStem.set(supportingStem, supporting);
    } else if (parseReceiptFilename(filename)) {
      const identity = receiptIdentity(filename);
      const primaryFilenames = primaryByStem.get(identity) ?? [];
      primaryFilenames.push(filename);
      primaryByStem.set(identity, primaryFilenames);
    } else {
      invalid.push(filename);
    }
  }

  if (invalid.length > 0) {
    throw new Error(`Unrecognized receipt filenames: ${invalid.join(", ")}`);
  }

  const supportingByPrimary = new Map();
  const primaryFilenames = [...primaryByStem.values()].flat();

  for (const [supportingStem, supporting] of supportingByStem) {
    // A description identifies one expense when base metadata is identical.
    const matches = primaryByStem.get(supportingStem) ?? primaryFilenames.filter(
      (filename) => filename.slice(0, -extname(filename).length) === supportingStem,
    );

    if (matches.length === 0) {
      throw new Error(`Supporting files have no primary receipt: ${supportingStem}`);
    }

    if (matches.length > 1) {
      throw new Error(
        `Supporting files match multiple primary receipts: ${supportingStem}`,
      );
    }

    const [primary] = matches;
    supportingByPrimary.set(primary, [
      ...(supportingByPrimary.get(primary) ?? []),
      ...supporting,
    ]);
  }

  const groups = primaryFilenames.map((primaryFilename) => {
    const supporting = (supportingByPrimary.get(primaryFilename) ?? [])
      .sort((left, right) => left.number - right.number);
    const expectedNumbers = supporting.map((_, index) => index + 2);
    const actualNumbers = supporting.map(({number}) => number);

    if (actualNumbers.some((number, index) => number !== expectedNumbers[index])) {
      throw new Error(
        `Supporting files for ${primaryFilename} must be numbered consecutively from 2`,
      );
    }

    return [
      join(directory, primaryFilename),
      ...supporting.map(({filename}) => join(directory, filename)),
    ];
  });

  if (groups.length === 0) {
    throw new Error(`No primary receipt files found in ${directory}`);
  }

  return groups;
}

async function expandReceiptGroups(paths) {
  if (!paths?.length) {
    throw new Error("At least one receipt path is required");
  }

  const pathStats = await Promise.all(paths.map((path) => stat(path)));
  const directories = pathStats.filter((entry) => entry.isDirectory());

  if (directories.length === 0) {
    return [paths];
  }

  if (paths.length !== 1 || directories.length !== 1) {
    throw new Error("A receipt directory must be the only input path");
  }

  return discoverReceiptGroups(paths[0]);
}

function csvCell(value) {
  if (typeof value === "number") {
    return String(value);
  }

  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function expenseDescription(summary) {
  const original = summary.originalCurrency && summary.originalCurrency !== "SEK"
    ? new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: summary.originalCurrency,
      currencyDisplay: "code",
    }).format(summary.originalAmount).replaceAll("\u00a0", " ")
    : null;
  const attendees = summary.attendees?.length
    ? `Attendees: ${new Intl.ListFormat("en", {style: "long"}).format(summary.attendees)}`
    : null;

  return [summary.merchant, summary.note, original, attendees]
    .filter(Boolean).join(" — ");
}

export function formatExpenseCsv(summaries, submittedDate) {
  const rows = summaries.map((summary) => [
    summary.amount,
    summary.receiptDate,
    submittedDate,
    "",
    expenseDescription(summary),
  ]);

  return [
    ["Amount", "Purchase date", "Receipt submitted", "Paid", "Description"],
    ...rows,
  ].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

export async function writeExpenseCsv(
  directory,
  summaries,
  submittedDate = new Date().toISOString().slice(0, 10),
) {
  const path = join(directory, "pleo-expenses.csv");
  await writeFile(path, formatExpenseCsv(summaries, submittedDate));
  return path;
}

export async function extractPdfText(buffer) {
  const document = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    standardFontDataUrl: STANDARD_FONT_DATA_URL,
    useWorkerFetch: false,
  }).promise;
  const pages = [];

  for (let number = 1; number <= document.numPages; number += 1) {
    const page = await document.getPage(number);
    const content = await page.getTextContent();
    pages.push(content.items.map((item) => item.str).join(" "));
  }

  return pages.join("\n");
}

const MONTHS = new Map([
  ["january", 1],
  ["januari", 1],
  ["february", 2],
  ["februari", 2],
  ["march", 3],
  ["mars", 3],
  ["april", 4],
  ["may", 5],
  ["maj", 5],
  ["june", 6],
  ["juni", 6],
  ["july", 7],
  ["juli", 7],
  ["august", 8],
  ["september", 9],
  ["october", 10],
  ["oktober", 10],
  ["november", 11],
  ["december", 12],
]);

function parseDate(text) {
  const isoMatch = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);

  if (isoMatch) {
    return isoMatch[0];
  }

  const namedMatch = text.match(
    /\b(\d{1,2})\s+([A-Za-zÅÄÖåäö]+)\s+(20\d{2})\b/i,
  );

  if (!namedMatch) {
    return null;
  }

  const month = MONTHS.get(namedMatch[2].toLowerCase());

  if (!month) {
    return null;
  }

  return [
    namedMatch[3],
    String(month).padStart(2, "0"),
    namedMatch[1].padStart(2, "0"),
  ].join("-");
}

function parseMoney(text) {
  const match = text.match(
    /(?:Summa\s+betalt|Total(?:\s+paid)?)\s*:?\s*([\d\s.,]+)\s*([A-Z]{3})/i,
  );

  if (!match) {
    return {};
  }

  const normalized = match[1]
    .replace(/\s/g, "")
    .replace(/,(?=\d{1,2}$)/, ".");

  return {
    amount: Number(normalized),
    currency: match[2].toUpperCase(),
  };
}

function parseMerchant(text) {
  const recipient = text.match(/Betalningsmottagare\s*:\s*([^,\n.]+)/i);

  if (recipient) {
    return recipient[1].trim();
  }

  const receipt = text.match(/Kvitto\s+från\s+([^\n.]+)/i);
  return receipt?.[1].trim() ?? null;
}

export function parseReceipt(text, overrides = {}) {
  const money = parseMoney(text);
  const receipt = {
    amount: overrides.amount ? Number(overrides.amount) : money.amount,
    currency: overrides.currency?.toUpperCase() ?? money.currency,
    date: overrides.date ?? parseDate(text),
    merchant: overrides.merchant ?? parseMerchant(text),
  };

  if (!Number.isFinite(receipt.amount) || receipt.amount <= 0) {
    throw new Error("Could not extract a positive amount; use --amount");
  }

  if (!receipt.currency) {
    throw new Error("Could not extract the currency; use --currency");
  }

  if (!/^20\d{2}-\d{2}-\d{2}$/.test(receipt.date ?? "")) {
    throw new Error("Could not extract the receipt date; use --date");
  }

  if (!receipt.merchant) {
    throw new Error("Could not extract the merchant; use --merchant");
  }

  return receipt;
}

function deterministicUuid(buffer) {
  const bytes = createHash("sha256").update(buffer).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

function normalize(value) {
  return value.toLocaleLowerCase("en").replace(/\s+/g, " ").trim();
}

function slugify(value) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("en")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function uniqueWordToken(item, items, label) {
  const words = slugify(label(item))
    .split("-")
    .filter((word) => word.length >= 3 && !TOKEN_STOP_WORDS.has(word));

  return words.find((word) => (
    items.filter((candidate) => slugify(label(candidate)).split("-").includes(word))
      .length === 1
  ));
}

export function catalogEntries(items, label, overrides = new Map()) {
  return items.map((item) => {
    const name = label(item).trim();
    const token = overrides.get(name)
      ?? uniqueWordToken(item, items, label)
      ?? slugify(name);

    return {item, name, token};
  });
}

export function selectUnique(items, query, label, kind) {
  const needle = normalize(query);
  const exact = items.filter((item) => normalize(label(item)) === needle);
  const matches = exact.length > 0
    ? exact
    : items.filter((item) => normalize(label(item)).includes(needle));

  if (matches.length === 0) {
    throw new Error(`No ${kind} matched "${query}"`);
  }

  if (matches.length > 1) {
    const names = matches.map(label).join(", ");
    throw new Error(`Multiple ${kind} values matched "${query}": ${names}`);
  }

  return matches[0];
}

function selectCatalogEntry(entries, query, kind) {
  const needle = normalize(query);
  const tokenMatches = entries.filter((entry) => normalize(entry.token) === needle);

  if (tokenMatches.length === 1) {
    return tokenMatches[0];
  }

  const item = selectUnique(
    entries,
    query,
    (entry) => entry.name,
    kind,
  );

  return item;
}

export function attendeeEntries(attendees) {
  const entries = attendees
    .filter((attendee) => !attendee.isDeactivated)
    .map((item) => {
      const name = [item.firstName, item.lastName]
        .filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      return {item, name, token: slugify(name)};
    });

  return entries.map((entry) => {
    const unique = entry.token && entries.filter(
      (candidate) => candidate.token === entry.token,
    ).length === 1;
    const token = unique ? entry.token : [
      entry.token || "attendee",
      entry.item.type.toLowerCase(),
      entry.item.id,
    ].join("-");

    return {...entry, token};
  }).sort((left, right) => left.token.localeCompare(right.token));
}

export function resolveAttendees(entries, queries = []) {
  const selected = queries.map((query) => {
    if (!query.trim()) {
      throw new Error("An attendee token or name is required");
    }
    return selectCatalogEntry(entries, query, "attendee");
  });
  return selected.filter((entry, index) => selected.findIndex(
    (candidate) => candidate.item.id === entry.item.id
      && candidate.item.type === entry.item.type,
  ) === index);
}

function formatCatalog(entries) {
  const width = Math.max("TOKEN".length, ...entries.map((entry) => entry.token.length));
  const lines = [
    `${"TOKEN".padEnd(width)}  NAME`,
    `${"-".repeat(width)}  ${"-".repeat(4)}`,
    ...entries.map((entry) => `${entry.token.padEnd(width)}  ${entry.name}`),
  ];

  return `${lines.join("\n")}\n`;
}

function humanizeStatus(status) {
  return status
    .toLocaleLowerCase("en")
    .replaceAll("_", " ")
    .replace(/^./, (character) => character.toUpperCase());
}

function formatNumber(number) {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 2,
  }).format(number);
}

function formatTable(headings, rows, rightAligned = []) {
  const normalizedHeadings = headings.map((heading) => heading.normalize("NFC"));
  const normalizedRows = rows.map((row) => row.map(
    (value) => String(value).normalize("NFC"),
  ));
  const widths = normalizedHeadings.map((heading, index) => Math.max(
    heading.length,
    ...normalizedRows.map((row) => row[index].length),
  ));
  const formatRow = (row) => row
    .map((value, index) => (
      rightAligned.includes(index)
        ? value.padStart(widths[index])
        : value.padEnd(widths[index])
    ))
    .join("  ")
    .trimEnd();

  return [
    formatRow(normalizedHeadings),
    formatRow(widths.map((width) => "-".repeat(width))),
    ...normalizedRows.map(formatRow),
  ].join("\n");
}

function formatApprovedReimbursementBalance(balance) {
  const label = balance.amount < 0
    ? "Owed to company"
    : "Approved, awaiting payout";
  const amount = formatNumber(Math.abs(balance.amount));

  return `${label}: ${amount} ${balance.currency}`;
}

function formatRecentExpenses(expenses, approvedReimbursementBalance) {
  if (expenses.length === 0) {
    return [
      "No recent expenses found.",
      ...(approvedReimbursementBalance
        ? ["", formatApprovedReimbursementBalance(approvedReimbursementBalance)]
        : []),
      "",
    ].join("\n");
  }

  const rows = expenses.map((expense) => [
    expense.date || "—",
    expense.merchant,
    expense.amount === null
      ? "—"
      : `${formatNumber(expense.amount)} ${expense.currency ?? ""}`.trim(),
    humanizeStatus(expense.status),
    humanizeStatus(expense.reviewStatus),
    humanizeStatus(expense.receiptStatus),
  ]);
  const headings = [
    "DATE",
    "MERCHANT",
    "AMOUNT",
    "STATUS",
    "REVIEW",
    "RECEIPT",
  ];
  const totals = summarizeRecentExpenses(expenses);
  const totalRows = totals.map((total) => [
    humanizeStatus(total.status),
    total.expenseCount,
    total.receiptCount,
    `${formatNumber(total.amount)} ${total.currency}`,
  ]);
  const balanceLines = approvedReimbursementBalance
    ? [
      "",
      formatApprovedReimbursementBalance(approvedReimbursementBalance),
    ]
    : [];

  return [
    formatTable(headings, rows, [2]),
    ...balanceLines,
    "",
    "Totals by review status",
    formatTable(
      ["STATUS", "EXPENSES", "RECEIPTS", "AMOUNT"],
      totalRows,
      [1, 2, 3],
    ),
    "",
  ].join("\n");
}

function countryEntries() {
  return Object.entries(isoCountries.getNames("en", {select: "official"}))
    .map(([code, name]) => ({
      item: code,
      name,
      token: code.toLocaleLowerCase("en"),
    }))
    .sort((left, right) => left.token.localeCompare(right.token));
}

export function resolveCountryCode(query) {
  const needle = normalize(query);
  const entry = countryEntries().find(
    (candidate) => normalize(candidate.token) === needle,
  );

  if (!entry) {
    throw new Error(
      `No country token matched "${query}"; use ./pleo countries`,
    );
  }

  return entry.item;
}

export function formatExpense(summary, {dryRun, expenseId}) {
  const rows = [
    ["Primary receipt", summary.primaryReceipt],
    ["Merchant", summary.merchant],
    ["Amount", `${summary.amount} ${summary.currency}`],
    ["Receipt date", summary.receiptDate],
    ["Accounting date", summary.accountingDate],
    ["Category", summary.category],
    ["Project", summary.project ?? "None"],
    ["Country", summary.country],
    ["Attendees", summary.attendees?.join(", ") || "None"],
    ["Note", summary.note || "None"],
    ["Receipt files", String(summary.receiptFiles)],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  const heading = dryRun
    ? "Dry run — nothing was created"
    : `Expense created: ${expenseId}`;
  const lines = [
    heading,
    "",
    ...rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`),
  ];

  if (dryRun) {
    lines.push("", "Repeat with --submit to create this expense.");
  } else {
    lines.push(
      "",
      `${summary.receiptFiles} receipt ${summary.receiptFiles === 1 ? "was" : "files were"} uploaded successfully.`,
    );
  }

  return `${lines.join("\n")}\n`;
}

export function findPleoBffOrigin(resources) {
  for (const resource of resources) {
    const url = new URL(resource);

    if (/(^|\.)product-web-v\d+-bff\.pleo\.io$/.test(url.hostname)) {
      return url.origin;
    }
  }

  return null;
}

async function capturePleoSession(browser) {
  const existingPages = await browser.pages();
  const page = await browser.newPage({background: true});
  const bffRequestPromise = page.waitForRequest(
    (request) => findPleoBffOrigin([request.url()]) !== null,
    {timeout: 10000},
  ).catch(() => null);

  try {
    await page.goto(PLEO_APP_URL, {waitUntil: "domcontentloaded"});
    const companyId = await page.evaluate(
      () => localStorage.getItem("@pleo/companyId"),
    );

    if (!companyId) {
      throw new Error("Pleo did not expose an active company ID");
    }

    const accessToken = await page.evaluate(async (activeCompanyId) => {
      const response = await fetch(
        `https://auth.pleo.io/sca/session?companyId=${activeCompanyId}`,
        {credentials: "include"},
      );

      if (!response.ok) {
        throw new Error(`Pleo authentication returned ${response.status}`);
      }

      const session = await response.json();
      return session.accessToken;
    }, companyId);

    if (!accessToken) {
      throw new Error("Pleo did not return an access token");
    }

    let bffOrigin = null;

    for (const candidate of [...existingPages, page]) {
      if (!candidate.url().startsWith("https://app.pleo.io/")) {
        continue;
      }

      const resources = await candidate.evaluate(() => (
        performance.getEntriesByType("resource")
          .map((entry) => entry.name)
      ));
      const origin = findPleoBffOrigin(resources);

      if (origin) {
        bffOrigin = origin;
        break;
      }
    }

    if (!bffOrigin) {
      const bffRequest = await bffRequestPromise;
      bffOrigin = bffRequest
        ? findPleoBffOrigin([bffRequest.url()])
        : null;
    }

    if (!bffOrigin) {
      throw new Error("Open Pleo once so the CLI can discover its API endpoint");
    }

    return {
      authorization: `Bearer ${accessToken}`,
      bffOrigin,
      companyId,
    };
  } finally {
    await page.close();
  }
}

export async function requestJson(url, {authorization, body, method = "GET"}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const needsPayloadHash = ["POST", "PUT"].includes(method.toUpperCase());
  const response = await fetch(url, {
    body: payload,
    headers: {
      accept: "application/json",
      authorization,
      ...(body === undefined ? {} : {"content-type": "application/json"}),
      // CloudFront requires the SHA-256 of the exact body sent to Pleo's BFF.
      ...(needsPayloadHash ? {
        "x-amz-content-sha256": createHash("sha256")
          .update(payload ?? "").digest("hex"),
      } : {}),
      referer: "https://app.pleo.io/",
    },
    method,
  });
  const text = await response.text();
  let data = null;

  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!response.ok) {
    throw new Error(`${method} ${url} returned ${response.status}: ${text}`);
  }

  return data;
}

function trpcData(response, batched = false) {
  const result = batched ? response?.[0] : response;
  return result?.result?.data;
}

function recentDateRange() {
  const now = new Date();
  const from = new Date(now);
  from.setUTCFullYear(from.getUTCFullYear() - 5);

  return {
    from: from.toISOString().slice(0, 10),
    to: now.toISOString().slice(0, 10),
  };
}

async function fetchRecentExpenses(session, limit) {
  const expenses = [];
  let cursor;

  while (expenses.length < limit) {
    const input = {
      filters: {dateRange: recentDateRange()},
      fetchCount: true,
      ...(cursor === undefined ? {} : {cursor}),
    };
    const query = encodeURIComponent(JSON.stringify(input));
    const response = await requestJson(
      `${session.bffOrigin}/expenses.expenseList.getExpenses?input=${query}`,
      {authorization: session.authorization},
    );
    const page = trpcData(response);

    if (!Array.isArray(page?.expenses)) {
      throw new Error("Pleo returned an invalid recent expenses response");
    }

    expenses.push(...page.expenses);

    if (page.next === undefined || page.next === null) {
      break;
    }

    cursor = page.next;
  }

  return expenses
    .slice(0, limit)
    .map(normalizeRecentExpense);
}

async function fetchApprovedReimbursementBalance(session) {
  const response = await requestJson(
    `${session.bffOrigin}/expenses.employeeBalance.getDetails?input=%7B%7D`,
    {authorization: session.authorization},
  );
  const balance = trpcData(response)?.approvedBalance;

  return balance ? normalizeMinorMoney(balance) : null;
}

async function fetchCategories(session) {
  const url = [
    "https://api.pleo.io/rest/v1/companies",
    session.companyId,
    "account-categories?eager=true&sortBy=createdAt&order=DESC",
  ].join("/");
  const categories = await requestJson(url, {
    authorization: session.authorization,
  });

  return categories
    .filter((category) => !category.hidden && category.selectable)
    .flatMap((category) => category.accounts ?? [])
    .filter((account) => !account.hidden && account.name.trim());
}

async function fetchAttendees(session) {
  const input = encodeURIComponent(JSON.stringify({orgWide: false}));
  const response = await requestJson(
    `${session.bffOrigin}/expenses.addExpense.getAttendees?input=${input}`,
    {authorization: session.authorization},
  );
  const attendees = trpcData(response);

  if (!Array.isArray(attendees) || attendees.some((attendee) => (
    !attendee || typeof attendee.id !== "string" || !attendee.id
    || !["Employee", "Contact"].includes(attendee.type)
  ))) {
    throw new Error("Pleo returned an invalid attendees response");
  }

  return attendeeEntries(attendees);
}

async function fetchProjectGroup(session) {
  const input = encodeURIComponent(JSON.stringify({
    tagGroupSettingsDrawer: false,
    tagTableDisplayName: false,
  }));
  const response = await requestJson(
    `${session.bffOrigin}/expenses.tagGroups.getAvailableTagGroups?input=${input}`,
    {authorization: session.authorization},
  );
  const groups = trpcData(response);
  const group = groups.find(
    (candidate) => (
      candidate.code === "projects"
      || normalize(candidate.name).includes("project")
    ),
  );

  if (!group) {
    throw new Error("Pleo did not return a project tag group");
  }

  return group;
}

async function resolveExpenseFields(session, options, receipt) {
  const headers = {authorization: session.authorization};
  const [accounts, projectGroup, allowedResponse, attendees] =
    await Promise.all([
      fetchCategories(session),
      options.project ? fetchProjectGroup(session) : null,
      requestJson(
        `${session.bffOrigin}/expenses.addExpense.getExpenseAllowedFrom?input=%7B%7D`,
        headers,
      ),
      options.attendees?.length ? fetchAttendees(session) : [],
    ]);
  const categoryEntry = selectCatalogEntry(
    catalogEntries(accounts, (account) => account.name),
    options.category,
    "category",
  );
  const projectEntry = projectGroup
    ? selectCatalogEntry(
      catalogEntries(projectGroup.tags, (tag) => tag.label),
      options.project,
      "project",
    )
    : null;
  const allowedFrom = trpcData(allowedResponse).slice(0, 10);
  const accountingDate = receipt.date < allowedFrom ? allowedFrom : receipt.date;
  const country = resolveCountryCode(options.country);

  return {
    accountingDate,
    allowedFrom,
    attendees: resolveAttendees(attendees, options.attendees),
    category: categoryEntry.item,
    country,
    project: projectEntry?.item ?? null,
    projectGroup,
  };
}

async function createExpense(session, data) {
  const response = await requestJson(
    `${session.bffOrigin}/expenses.addExpense.createOutOfPocketExpense?batch=1`,
    {
      authorization: session.authorization,
      body: {0: data},
      method: "POST",
    },
  );
  const created = trpcData(response, true);

  if (!created?.accountingEntryId) {
    throw new Error("Pleo did not return an accounting entry ID");
  }

  return created;
}

async function uploadReceipt(session, accountingEntryId, buffer, mimeType) {
  const url = [
    "https://api.pleo.io/rest/v6/accounting-entries",
    accountingEntryId,
    "receipts?source=USER",
  ].join("/");
  const response = await fetch(url, {
    body: buffer,
    headers: {
      accept: "application/json",
      authorization: session.authorization,
      "content-type": mimeType,
      referer: "https://app.pleo.io/",
    },
    method: "POST",
  });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(`Receipt upload returned ${response.status}: ${text}`);
  }

  return text ? JSON.parse(text) : null;
}

function validateOptions(options) {
  if (!options.receipts?.length) {
    throw new Error("At least one receipt path is required");
  }

  if (options.project === undefined) {
    throw new Error(
      "A project token is required in the filename or with --project",
    );
  }

  if (!options.category) {
    throw new Error(
      "A category token is required in the filename or with --category",
    );
  }

  if (!options.country) {
    throw new Error(
      "A country token is required in the filename or with --country",
    );
  }

  const invalidFiles = options.receipts.filter(
    (path) => !receiptMimeType(path),
  );

  if (invalidFiles.length > 0) {
    throw new Error(
      `Only PDF and PNG files are supported: ${invalidFiles.join(", ")}`,
    );
  }
}

function validateBrowser() {
  if (!process.env.HOST_BROWSER_URL || !process.env.HOST_BROWSER_TOKEN) {
    throw new Error("The host browser environment is unavailable");
  }
}

export async function readReceiptMetadata(receiptPath) {
  const path = join(dirname(receiptPath), "pleo-receipts.json");
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return {};
    }
    throw error;
  }

  const metadata = JSON.parse(text);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error(`Invalid receipt metadata: ${path}`);
  }
  const entry = metadata[basename(receiptPath)];
  if (entry === undefined) {
    return {};
  }
  if (
    !entry || !Number.isFinite(entry.originalAmount) || entry.originalAmount <= 0
    || !Intl.supportedValuesOf("currency").includes(entry.originalCurrency)
  ) {
    throw new Error(`Invalid original amount or currency for ${basename(receiptPath)} in ${path}`);
  }

  return {
    originalAmount: entry.originalAmount,
    originalCurrency: entry.originalCurrency,
  };
}

async function prepareExpense(session, parsedOptions) {
  const filenameOptions = parseReceiptFilename(parsedOptions.receipts[0]) ?? {};
  const options = {
    ...filenameOptions,
    ...parsedOptions,
  };

  validateOptions(options);

  const receiptBuffers = await Promise.all(
    options.receipts.map((path) => readFile(path)),
  );
  const receiptBuffer = receiptBuffers[0];
  const primaryExtension = extname(options.receipts[0])
    .toLocaleLowerCase("en");
  const receiptText = primaryExtension === ".pdf"
    ? await extractPdfText(receiptBuffer)
    : "";
  const receipt = parseReceipt(receiptText, options);
  const resolved = await resolveExpenseFields(session, options, receipt);
  const metadata = await readReceiptMetadata(options.receipts[0]);
  const summary = {
    ...metadata,
    accountingDate: resolved.accountingDate,
    amount: receipt.amount,
    attendees: resolved.attendees.map((entry) => entry.name),
    category: resolved.category.name.trim(),
    country: resolved.country,
    currency: receipt.currency,
    merchant: receipt.merchant,
    note: normalizeNote(options.note),
    primaryReceipt: basename(options.receipts[0]),
    project: resolved.project?.label ?? null,
    receiptFiles: options.receipts.length,
    receiptDate: receipt.date,
  };

  return {
    options,
    receipt,
    receiptBuffer,
    receiptBuffers,
    resolved,
    summary,
  };
}

async function submitExpense(session, prepared) {
  const {
    options,
    receipt,
    receiptBuffer,
    receiptBuffers,
    resolved,
    summary,
  } = prepared;

  const expense = await createExpense(session, buildExpenseData({
    options,
    receipt,
    receiptBuffer,
    resolved,
  }));
  let uploaded = 0;

  for (let index = 0; index < receiptBuffers.length; index += 1) {
    try {
      await uploadReceipt(
        session,
        expense.accountingEntryId,
        receiptBuffers[index],
        receiptMimeType(options.receipts[index]),
      );
      uploaded += 1;
    } catch (error) {
      throw new Error([
        `Expense ${expense.accountingEntryId} was created`,
        `${uploaded}/${receiptBuffers.length} receipt files were uploaded`,
        `${basename(options.receipts[index])} failed: ${error.message}`,
      ].join(", "));
    }
  }

  return {
    dryRun: false,
    expenseId: expense.accountingEntryId,
    receiptsUploaded: uploaded,
    summary,
  };
}

export function buildExpenseData({options, receipt, receiptBuffer, resolved}) {
  return {
    accountId: resolved.category.id,
    amount: {
      currency: receipt.currency,
      value: receipt.amount,
    },
    attendees: (resolved.attendees ?? []).map(({item}) => ({
      id: item.id,
      type: item.type,
    })),
    idempotencyKey: deterministicUuid(receiptBuffer),
    merchantAddress: {
      country: resolved.country,
    },
    merchantName: receipt.merchant,
    note: normalizeNote(options.note),
    performed: `${resolved.accountingDate}T12:00:00.000Z`,
    tagGroups: resolved.project ? [{
      groupId: resolved.projectGroup.id,
      rowId: resolved.project.value,
    }] : [],
  };
}

export async function main(argv = process.argv.slice(2)) {
  const parsedOptions = parseArgs(argv);

  if (parsedOptions.help) {
    process.stdout.write(usage());
    return;
  }

  if (parsedOptions.command === "countries") {
    const entries = countryEntries();
    process.stdout.write(parsedOptions.json
      ? `${JSON.stringify(entries.map(({name, token}) => ({name, token})), null, 2)}\n`
      : formatCatalog(entries));
    return;
  }

  let expenseDirectory = null;

  if (
    parsedOptions.command === "expense"
    && parsedOptions.receipts?.length === 1
    && (await stat(parsedOptions.receipts[0])).isDirectory()
  ) {
    [expenseDirectory] = parsedOptions.receipts;
  }

  const receiptGroups = parsedOptions.command === "expense"
    ? await expandReceiptGroups(parsedOptions.receipts)
    : null;
  const recentLimit = parsedOptions.command === "recent"
    ? parseRecentLimit(parsedOptions.limit)
    : null;

  validateBrowser();
  const browser = await puppeteer.connect({
    browserURL: process.env.HOST_BROWSER_URL,
    wsOptions: {
      headers: {Authorization: `Bearer ${process.env.HOST_BROWSER_TOKEN}`},
    },
  });

  try {
    const session = await capturePleoSession(browser);

    if (parsedOptions.command === "attendees") {
      const entries = await fetchAttendees(session);
      process.stdout.write(parsedOptions.json
        ? `${JSON.stringify(entries.map(({item, name, token}) => ({
          name,
          token,
          type: item.type,
          company: item.companyName ?? null,
        })), null, 2)}\n`
        : `${formatTable(["TOKEN", "NAME", "TYPE", "COMPANY"], entries.map(
          ({item, name, token}) => [token, name, item.type, item.companyName ?? ""],
        ))}\n`);
      return;
    }

    if (parsedOptions.command === "categories") {
      const accounts = await fetchCategories(session);
      const entries = catalogEntries(
        accounts,
        (account) => account.name,
      ).sort((left, right) => left.token.localeCompare(right.token));

      process.stdout.write(parsedOptions.json
        ? `${JSON.stringify(entries.map(({name, token}) => ({name, token})), null, 2)}\n`
        : formatCatalog(entries));
      return;
    }

    if (parsedOptions.command === "projects") {
      const projectGroup = await fetchProjectGroup(session);
      const entries = catalogEntries(
        projectGroup.tags,
        (tag) => tag.label,
      ).sort((left, right) => left.token.localeCompare(right.token));

      process.stdout.write(parsedOptions.json
        ? `${JSON.stringify(entries.map(({name, token}) => ({name, token})), null, 2)}\n`
        : formatCatalog(entries));
      return;
    }

    if (parsedOptions.command === "recent") {
      const [expenses, approvedReimbursementBalance] = await Promise.all([
        fetchRecentExpenses(session, recentLimit),
        fetchApprovedReimbursementBalance(session),
      ]);
      process.stdout.write(parsedOptions.json
        ? `${JSON.stringify({
          approvedReimbursementBalance,
          expenses,
          totals: summarizeRecentExpenses(expenses),
        }, null, 2)}\n`
        : formatRecentExpenses(expenses, approvedReimbursementBalance));
      return;
    }

    const preparedExpenses = [];

    for (const receipts of receiptGroups) {
      preparedExpenses.push(await prepareExpense(session, {
        ...parsedOptions,
        receipts,
      }));
    }

    const expenseCsvPath = expenseDirectory
      ? await writeExpenseCsv(
        expenseDirectory,
        preparedExpenses.map(({summary}) => summary),
      )
      : null;

    const results = [];

    for (const prepared of preparedExpenses) {
      const result = parsedOptions.submit
        ? await submitExpense(session, prepared)
        : {dryRun: true, summary: prepared.summary};
      results.push(result);

      if (!parsedOptions.json) {
        process.stdout.write(formatExpense(result.summary, {
          dryRun: result.dryRun,
          expenseId: result.expenseId,
        }));

        if (preparedExpenses.length > 1) {
          process.stdout.write("\n");
        }
      }
    }

    if (expenseCsvPath && !parsedOptions.json) {
      process.stdout.write(`CSV saved: ${expenseCsvPath}\n`);
    }

    if (parsedOptions.json) {
      const output = results.map((result) => ({
        dryRun: result.dryRun,
        ...(result.expenseId ? {expenseId: result.expenseId} : {}),
        ...(result.receiptsUploaded === undefined
          ? {}
          : {receiptsUploaded: result.receiptsUploaded}),
        ...result.summary,
      }));

      process.stdout.write(`${JSON.stringify(
        output.length === 1 ? output[0] : output,
        null,
        2,
      )}\n`);
    }
  } finally {
    await browser.disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({at: "error", message: error.message})}\n`);
    process.exitCode = 1;
  });
}
