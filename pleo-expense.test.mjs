import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import test from "node:test";

import {
  attendeeEntries,
  resolveAttendees,
  buildExpenseData,
  catalogEntries,
  discoverReceiptGroups,
  findPleoBffOrigin,
  formatExpense,
  formatExpenseCsv,
  normalizeMinorMoney,
  normalizeRecentExpense,
  normalizeNote,
  parseArgs,
  parseRecentLimit,
  parseReceipt,
  parseReceiptFilename,
  receiptMimeType,
  requestJson,
  readReceiptMetadata,
  resolveCountryCode,
  selectUnique,
  summarizeRecentExpenses,
  writeExpenseCsv,
} from "./pleo-expense.mjs";

test("parses a receipt", () => {
  const receipt = parseReceipt(`
    Tack för ditt köp den 15 januari 2026 09:20
    Summa betalt: 42 EUR
    Varav moms 6,0%: 2,38 EUR
    Betalningsmottagare: Example Transit AB, momsregistreringsnummer
  `);

  assert.deepEqual(receipt, {
    amount: 42,
    currency: "EUR",
    date: "2026-01-15",
    merchant: "Example Transit AB",
  });
});

test("parses CLI options", () => {
  assert.deepEqual(
    parseArgs(["expense", "receipt.pdf", "--project", "alpha", "--submit"]),
    {
      command: "expense",
      project: "alpha",
      receipts: ["receipt.pdf"],
      submit: true,
    },
  );
});

test("parses recent expense options", () => {
  assert.deepEqual(
    parseArgs(["recent", "--limit", "5", "--json"]),
    {
      command: "recent",
      json: true,
      limit: "5",
      submit: false,
    },
  );
  assert.equal(parseRecentLimit("5"), 5);
  assert.throws(() => parseRecentLimit("0"), /positive integer/);
});

test("discovers the current versioned Pleo BFF origin", () => {
  assert.equal(
    findPleoBffOrigin([
      "https://app.pleo.io/static/app.js",
      "https://example.product-web-v3-bff.pleo.io/expenses.expenseList.getExpenses",
    ]),
    "https://example.product-web-v3-bff.pleo.io",
  );
});

test("normalizes a recent expense", () => {
  assert.deepEqual(
    normalizeRecentExpense({
      bill: {currency: "EUR", value: -42.5},
      expenseId: "expense-1",
      id: "entry-1",
      merchantName: "Example Transit",
      missingReceipts: false,
      performed: "2026-01-15T12:00:00.000Z",
      reviewStatus: "REVIEWED_AS_OKAY",
      status: "COMPLETED",
    }),
    {
      amount: 42.5,
      currency: "EUR",
      date: "2026-01-15",
      expenseId: "expense-1",
      id: "entry-1",
      merchant: "Example Transit",
      receiptStatus: "UPLOADED",
      reviewStatus: "REVIEWED_AS_OKAY",
      status: "COMPLETED",
    },
  );
});

test("normalizes a reimbursement balance from minor currency units", () => {
  assert.deepEqual(
    normalizeMinorMoney({currency: "SEK", value: 229376}),
    {amount: 2293.76, currency: "SEK"},
  );
});

test("labels reimbursement payouts without requiring receipts", () => {
  assert.deepEqual(
    normalizeRecentExpense({
      bill: {currency: "SEK", value: -100},
      expenseViewType: "reimbursement",
      family: "REIMBURSEMENT",
      id: "entry-1",
      missingReceipts: true,
      performed: "2026-01-15T12:00:00.000Z",
      reviewStatus: "NOT_REQUIRED",
      status: "COMPLETED",
    }),
    {
      amount: 100,
      currency: "SEK",
      date: "2026-01-15",
      expenseId: "entry-1",
      id: "entry-1",
      merchant: "Reimbursement",
      receiptStatus: "NOT_APPLICABLE",
      reviewStatus: "NOT_REQUIRED",
      status: "COMPLETED",
    },
  );
});

test("summarizes recent expenses by review status and currency", () => {
  assert.deepEqual(
    summarizeRecentExpenses([
      {
        amount: 10.25,
        currency: "EUR",
        receiptStatus: "UPLOADED",
        reviewStatus: "OK",
      },
      {
        amount: 4.75,
        currency: "EUR",
        receiptStatus: "MISSING",
        reviewStatus: "OK",
      },
      {
        amount: 20,
        currency: "SEK",
        receiptStatus: "UPLOADED",
        reviewStatus: "WAITING_FOR_REVIEWER",
      },
    ]),
    [
      {
        amount: 15,
        currency: "EUR",
        expenseCount: 2,
        receiptCount: 1,
        status: "OK",
      },
      {
        amount: 20,
        currency: "SEK",
        expenseCount: 1,
        receiptCount: 1,
        status: "WAITING_FOR_REVIEWER",
      },
    ],
  );
});

test("accepts supporting PDF files", () => {
  assert.deepEqual(
    parseArgs(["expense", "receipt.pdf", "statement.pdf"]),
    {
      command: "expense",
      receipts: ["receipt.pdf", "statement.pdf"],
      submit: false,
    },
  );
});

test("writes a directory expense CSV", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pleo-expense-test-"));
  context.after(() => rm(directory, {force: true, recursive: true}));

  const path = await writeExpenseCsv(directory, [{
    amount: 42.5,
    merchant: "Example Transit",
    note: "Client \"dinner\", team",
    receiptDate: "2026-01-15",
  }], "2026-12-15");

  assert.equal(basename(path), "pleo-expenses.csv");
  assert.equal(await readFile(path, "utf8"), [
    '"Amount","Purchase date","Receipt submitted","Paid","Description"',
    '42.5,"2026-01-15","2026-12-15","","Example Transit — Client ""dinner"", team"',
    "",
  ].join("\n"));
});

test("groups a receipt directory with mixed receipt formats", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pleo-expense-test-"));
  context.after(() => rm(directory, {force: true, recursive: true}));
  const first = "2026-01-15_Example_Transit_42_EUR_transport_alpha_DE";
  const second = "2026-01-16_Example_Hotel_120_EUR_lodging_alpha_DE";
  const filenames = [
    `${first}_Client_dinner.png`,
    `${first}_2.png`,
    `${first}_3.pdf`,
    `${second}.pdf`,
  ];

  await Promise.all(
    filenames.map((filename) => writeFile(join(directory, filename), "fixture")),
  );

  const groups = await discoverReceiptGroups(directory);

  assert.deepEqual(
    groups.map((group) => group.map((path) => basename(path))),
    [
      [`${first}_Client_dinner.png`, `${first}_2.png`, `${first}_3.pdf`],
      [`${second}.pdf`],
    ],
  );
});

test("groups identical receipt metadata by distinct comments", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pleo-expense-test-"));
  context.after(() => rm(directory, {force: true, recursive: true}));
  const stem = "2026-01-15_Example_Transit_42_EUR_transport_alpha_DE";
  const filenames = [
    `${stem}_Outbound.pdf`,
    `${stem}_Return.pdf`,
  ];

  await Promise.all(
    filenames.map((filename) => writeFile(join(directory, filename), "fixture")),
  );

  const groups = await discoverReceiptGroups(directory);

  assert.deepEqual(
    groups.map((group) => group.map((path) => basename(path))),
    filenames.map((filename) => [filename]),
  );
});

test("rejects ambiguous supporting files for identical metadata", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pleo-expense-test-"));
  context.after(() => rm(directory, {force: true, recursive: true}));
  const stem = "2026-01-15_Example_Transit_42_EUR_transport_alpha_DE";
  const filenames = [
    `${stem}_Outbound.pdf`,
    `${stem}_Return.pdf`,
    `${stem}_2.pdf`,
  ];

  await Promise.all(
    filenames.map((filename) => writeFile(join(directory, filename), "fixture")),
  );

  await assert.rejects(
    discoverReceiptGroups(directory),
    /Supporting files match multiple primary receipts/,
  );
});

test("parses expense metadata from a filename", () => {
  assert.deepEqual(
    parseReceiptFilename(
      "2026-01-15_Example_Transit_42_EUR_local-transport_alpha_DE.pdf",
    ),
    {
      amount: 42,
      category: "local-transport",
      country: "DE",
      currency: "EUR",
      date: "2026-01-15",
      merchant: "Example Transit",
      project: "alpha",
    },
  );
});

test("parses an empty project from a filename", () => {
  assert.deepEqual(
    parseReceiptFilename(
      "2026-01-15_Example_Transit_42_EUR_local-transport__DE.pdf",
    ),
    {
      amount: 42,
      category: "local-transport",
      country: "DE",
      currency: "EUR",
      date: "2026-01-15",
      merchant: "Example Transit",
      project: null,
    },
  );
});

test("omits project tags when an expense has no project", () => {
  const data = buildExpenseData({
    options: {},
    receipt: {
      amount: 42,
      currency: "EUR",
      merchant: "Example Transit",
    },
    receiptBuffer: Buffer.from("receipt"),
    resolved: {
      accountingDate: "2026-01-15",
      category: {id: "category-1"},
      country: "DE",
      project: null,
      projectGroup: null,
    },
  });

  assert.deepEqual(data.tagGroups, []);
});

test("requires a country token in a receipt filename", () => {
  assert.equal(
    parseReceiptFilename(
      "2026-01-15_Example_Transit_42_EUR_local-transport_alpha_DE.pdf",
    ).country,
    "DE",
  );
  assert.equal(
    parseReceiptFilename(
      "2026-01-15_Example_Transit_42_EUR_local-transport_alpha.pdf",
    ),
    null,
  );
});

test("parses an optional filename comment as the expense note", () => {
  assert.equal(
    parseReceiptFilename(
      "2026-01-15_Example_Transit_42_EUR_local-transport_alpha_DE_Client_dinner.pdf",
    ).note,
    "Client dinner",
  );
});

test("shows the expense note in a dry-run overview", () => {
  const output = formatExpense({
    accountingDate: "2026-01-15",
    amount: 42,
    category: "Local transport",
    country: "DE",
    currency: "EUR",
    merchant: "Example Transit",
    note: "Client dinner",
    primaryReceipt: "receipt.pdf",
    project: null,
    receiptDate: "2026-01-15",
    receiptFiles: 1,
  }, {dryRun: true});

  assert.match(output, /^Note\s+Client dinner$/m);
});

test("requires an exact ISO country token", () => {
  assert.equal(resolveCountryCode("GB"), "GB");
  assert.throws(
    () => resolveCountryCode("UK"),
    /No country token matched "UK"; use \.\/pleo countries/,
  );
});

test("normalizes a missing expense note to an empty string", () => {
  assert.equal(normalizeNote(undefined), "");
  assert.equal(normalizeNote("Client dinner"), "Client dinner");
});

test("parses expense metadata from a PNG filename", () => {
  assert.deepEqual(
    parseReceiptFilename(
      "2026-01-15_Example_Transit_42.50_EUR_local-transport_alpha_DE.png",
    ),
    {
      amount: 42.5,
      category: "local-transport",
      country: "DE",
      currency: "EUR",
      date: "2026-01-15",
      merchant: "Example Transit",
      project: "alpha",
    },
  );
});

test("selects the receipt MIME type from its extension", () => {
  assert.equal(receiptMimeType("receipt.PDF"), "application/pdf");
  assert.equal(receiptMimeType("receipt.PNG"), "image/png");
  assert.equal(receiptMimeType("receipt.jpg"), null);
});

test("generates a unique project token", () => {
  const projects = [
    {label: "2026 Sep - Alpha Conference (27)"},
    {label: "2026 Nov - Winter Meetup (28)"},
  ];
  const entries = catalogEntries(projects, (project) => project.label);

  assert.equal(entries[0].token, "alpha");
  assert.equal(entries[1].token, "winter");
});

test("requires a unique project match", () => {
  const items = [{label: "Alpha 2025"}, {label: "Alpha 2026"}];

  assert.throws(
    () => selectUnique(items, "Alpha", (item) => item.label, "project"),
    /Multiple project values matched/,
  );
});

test("resolves repeated attendee options into the preview and expense payload", () => {
  assert.equal(parseArgs(["attendees", "--json"]).command, "attendees");
  const options = parseArgs([
    "expense", "receipt.pdf", "--attendee", "alice-smith",
    "--attendee", "Bob Jones", "--attendee", "Alice Smith",
  ]);
  const attendees = resolveAttendees(attendeeEntries([
    {id: "employee-1", type: "Employee", firstName: "Alice", lastName: "Smith"},
    {id: "contact-1", type: "Contact", firstName: "Bob", lastName: "Jones"},
  ]), options.attendees);
  const data = buildExpenseData({
    options,
    receipt: {amount: 42, currency: "SEK", merchant: "Restaurant"},
    receiptBuffer: Buffer.from("receipt"),
    resolved: {
      accountingDate: "2026-12-18",
      attendees,
      category: {id: "category-1"},
      country: "SE",
    },
  });

  assert.deepEqual(data.attendees, [
    {id: "employee-1", type: "Employee"},
    {id: "contact-1", type: "Contact"},
  ]);
  assert.match(formatExpense({
    attendees: attendees.map((entry) => entry.name),
  }, {dryRun: true}), /^Attendees\s+Alice Smith, Bob Jones$/m);
});

test("requires unambiguous active attendees and distinguishes duplicate names", () => {
  const entries = attendeeEntries([
    {id: "1", type: "Employee", firstName: "Alice", lastName: "Smith"},
    {id: "2", type: "Contact", firstName: "Alice", lastName: "Smith"},
    {id: "3", type: "Employee", firstName: "Bob", isDeactivated: true},
  ]);

  assert.equal(new Set(entries.map((entry) => entry.token)).size, 2);
  assert.equal(resolveAttendees(entries, [entries[0].token])[0], entries[0]);
  assert.throws(() => resolveAttendees(entries, ["Alice Smith"]), /Multiple attendee/);
  assert.throws(() => resolveAttendees(entries, ["Bob"]), /No attendee/);
  assert.throws(() => resolveAttendees(entries, [" "]), /token or name is required/);
  assert.throws(() => parseArgs(["expense", "receipt.pdf", "--attendee"]), /Missing value/);
  assert.throws(() => parseArgs(["projects", "--attendee", "alice"]), /only supported/);
  assert.deepEqual(resolveAttendees(entries), []);
});

test("reads attendees and the description separately from receipt filenames", () => {
  const metadata = parseReceiptFilename(
    "2026-12-18_Cafe_42_SEK_external__se_attendees=alice-smith+bob-jones_Team_dinner.png",
  );
  assert.deepEqual(metadata, {
    amount: 42,
    attendees: ["alice-smith", "bob-jones"],
    category: "external",
    country: "SE",
    currency: "SEK",
    date: "2026-12-18",
    merchant: "Cafe",
    note: "Team dinner",
    project: null,
  });
  assert.deepEqual(parseReceiptFilename(
    "2026-12-18_Cafe_42_SEK_external__se_attendees=alice-smith.PDF",
  ).attendees, ["alice-smith"]);
  for (const suffix of ["attendees=", "attendees=alice++bob", "attendees=alice,bob"]) {
    assert.equal(parseReceiptFilename(
      `2026-12-18_Cafe_42_SEK_external__se_${suffix}.pdf`,
    ), null);
  }
});

test("keeps directory attendees, descriptions, and supporting files per expense", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pleo-attendees-test-"));
  context.after(() => rm(directory, {force: true, recursive: true}));
  const stem = "2026-12-18_Cafe_42_SEK_external__se";
  const first = `${stem}_attendees=alice-smith`;
  const second = `${stem}_attendees=bob-jones`;
  const filenames = [
    `${first}_Team_dinner.png`, `${first}_2.pdf`,
    `${second}_Client_lunch.pdf`, `${second}_2.png`,
  ];
  await Promise.all(filenames.map((filename) => writeFile(join(directory, filename), "fixture")));
  const groups = await discoverReceiptGroups(directory);
  assert.deepEqual(groups.map((group) => group.map((path) => basename(path))), [
    filenames.slice(0, 2), filenames.slice(2),
  ]);
  const entries = attendeeEntries([
    {id: "1", type: "Employee", firstName: "Alice", lastName: "Smith"},
    {id: "2", type: "Contact", firstName: "Bob", lastName: "Jones"},
  ]);
  const payloads = groups.map(([primary]) => {
    const options = {...parseReceiptFilename(primary), ...parseArgs(["expense", directory])};
    return buildExpenseData({
      options,
      receipt: parseReceipt("", options),
      receiptBuffer: Buffer.from(primary),
      resolved: {
        accountingDate: options.date,
        attendees: resolveAttendees(entries, options.attendees),
        category: {id: "category-1"},
        country: options.country,
      },
    });
  });
  assert.deepEqual(payloads.map(({attendees, note}) => ({attendees, note})), [
    {attendees: [{id: "1", type: "Employee"}], note: "Team dinner"},
    {attendees: [{id: "2", type: "Contact"}], note: "Client lunch"},
  ]);

  await writeFile(join(directory, `${stem}_2.pdf`), "fixture");
  await assert.rejects(discoverReceiptGroups(directory), /no primary receipt/);
});

test("groups supporting files by comment when expense metadata is identical", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pleo-comment-groups-"));
  context.after(() => rm(directory, {force: true, recursive: true}));
  const stem = "2026-12-14_Example_Air_230.10_SEK_related_alpha_fi";
  const filenames = [
    `${stem}_Internet_outbound.pdf`,
    `${stem}_Internet_outbound_2.png`,
    `${stem}_Internet_return.pdf`,
    `${stem}_Internet_return_2.png`,
  ];
  await Promise.all(filenames.map((filename) => writeFile(join(directory, filename), "fixture")));
  assert.deepEqual(
    (await discoverReceiptGroups(directory)).map((group) => group.map((path) => basename(path))),
    [filenames.slice(0, 2), filenames.slice(2)],
  );
  await writeFile(join(directory, `${stem}_Internet_unknown_2.png`), "fixture");
  await assert.rejects(discoverReceiptGroups(directory), /no primary receipt/);
});

test("includes original currency and readable attendees in CSV descriptions", () => {
  const csv = formatExpenseCsv([{
    amount: 733.17,
    currency: "SEK",
    merchant: "Example Cafe",
    note: "Team dinner",
    originalAmount: 105,
    originalCurrency: "AUD",
    attendees: ["Alice Example", "Bob Sample"],
    receiptDate: "2026-12-01",
  }, {
    amount: 29,
    currency: "SEK",
    merchant: "Example Transit",
    originalAmount: 29,
    originalCurrency: "SEK",
    attendees: [],
    receiptDate: "2026-12-01",
  }], "2026-12-18");

  assert.equal(csv, [
    '"Amount","Purchase date","Receipt submitted","Paid","Description"',
    '733.17,"2026-12-01","2026-12-18","","Example Cafe — Team dinner — AUD 105.00 — Attendees: Alice Example and Bob Sample"',
    '29,"2026-12-01","2026-12-18","","Example Transit"',
    "",
  ].join("\n"));
});

test("loads verified original amounts by primary filename and rejects invalid money", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pleo-metadata-test-"));
  context.after(() => rm(directory, {force: true, recursive: true}));
  const receipt = join(directory, "receipt.png");
  const path = join(directory, "pleo-receipts.json");
  assert.deepEqual(await readReceiptMetadata(receipt), {});
  const entry = {originalAmount: 35, originalCurrency: "AUD"};
  await writeFile(path, JSON.stringify({"receipt.png": entry}));
  assert.deepEqual(await readReceiptMetadata(receipt), entry);
  assert.deepEqual(await readReceiptMetadata(join(directory, "other.pdf")), {});
  for (const invalid of [
    {...entry, originalAmount: "35"},
    {...entry, originalAmount: 0},
    {...entry, originalCurrency: "XYZ"},
  ]) {
    await writeFile(path, JSON.stringify({"receipt.png": invalid}));
    await assert.rejects(readReceiptMetadata(receipt), /Invalid original amount or currency/);
  }
});

test("hashes the exact outgoing JSON bytes for Pleo POST and PUT requests", async (context) => {
  const requests = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(options);
    return new Response(JSON.stringify({ok: true}), {status: 200});
  });
  const body = {0: {merchantName: "Example Café", note: "Dinner \"team\"", amount: {value: 42}}};
  for (const method of ["POST", "PUT"]) {
    assert.deepEqual(await requestJson("https://example.invalid/expense", {
      authorization: "Bearer example-token", body, method,
    }), {ok: true});
    const request = requests.at(-1);
    assert.deepEqual(JSON.parse(request.body), body);
    assert.equal(request.headers["x-amz-content-sha256"],
      createHash("sha256").update(Buffer.from(request.body, "utf8")).digest("hex"));
  }
  await requestJson("https://example.invalid/expense", {authorization: "Bearer example-token"});
  assert.equal(requests.at(-1).headers["x-amz-content-sha256"], undefined);
  assert.equal(requests.at(-1).body, undefined);
});
