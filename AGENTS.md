# Browser file uploads

The authenticated host browser cannot read container filesystem paths such as
`/app/receipt.pdf`. Puppeteer's `ElementHandle.uploadFile()` may populate the
input with the filename while leaving the browser unable to read the file, so
the application can fail when it later uploads the contents.

For host-browser uploads, read the file in the container, transfer its bytes
through CDP, reconstruct a browser-native `File`, assign it with
`DataTransfer`, and dispatch `change`:

```js
const base64 = fs.readFileSync(path).toString("base64");

await page.evaluate(({base64, filename, type, selector}) => {
  const raw = atob(base64);
  const bytes = Uint8Array.from(raw, (character) => character.charCodeAt(0));
  const file = new File([bytes], filename, {type});
  const transfer = new DataTransfer();

  transfer.items.add(file);

  const input = document.querySelector(selector);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", {bubbles: true}));
}, {base64, filename, type: "application/pdf", selector});
```

Use `application/pdf` for PDF files and `image/png` for PNG files.

Verify success from the application's upload response and resulting UI state,
not merely from the filename appearing in the file input.

## Pleo expense entry

- Use `./pleo attendees`, `./pleo categories`, `./pleo countries`, and
  `./pleo projects` to obtain filename tokens.
- Country values must exactly match a token from `./pleo countries`.
- Use `./pleo recent [--limit NUMBER] [--json]` to inspect recent expenses,
  their transaction and review statuses, whether a receipt is uploaded, and
  the approved reimbursement balance awaiting payout.
- Name receipts as
  `YYYY-MM-DD_MERCHANT_AMOUNT_CURRENCY_CATEGORY_PROJECT_COUNTRY[_attendees=TOKEN+TOKEN][_COMMENT].{pdf,png}`.
- Store per-expense attendees after the country as `_attendees=TOKEN+TOKEN`,
  using tokens from `./pleo attendees`. Put the expense description after that
  segment. Supporting files repeat attendees but omit the description.
  Explicit `--attendee` options override filename attendees for every group.
- Leave the project segment empty (`CATEGORY__COUNTRY`) when an expense has no
  project.
- Use `./pleo expense RECEIPT [SUPPORTING ...]` for a dry run, then
  repeat with `--submit` after reviewing its resolved values.
- For directory processing, name supporting files after the primary receipt
  metadata, excluding its optional comment, with consecutive `_2`, `_3`, and
  later suffixes. The CLI validates every group before submitting it.
- Directory expense runs write `pleo-expenses.csv` with purchase and submission
  dates, an empty paid date, and a description containing merchant, note,
  verified original non-SEK amount, and resolved attendee names. Store original
  amounts in `pleo-receipts.json`, keyed by the exact primary filename, with
  numeric `originalAmount` and uppercase `originalCurrency` fields.
- Distinct comments may separate otherwise-identical primary receipt names.
  For those groups, supporting files must repeat the complete primary comment
  before `_2`, `_3`, etc. Comment-free supporting files remain ambiguous.
- Open temporary host-browser tabs with `browser.newPage({background: true})`
  so automation does not steal window focus.
- User-provided files are normally under `/app`; confirm with `pwd` and `ls`
  before searching elsewhere.
- Extract and verify the receipt's merchant, date, amount, currency, and VAT
  before entering the expense.
- Pleo's amount control initially renders as `type="text"`, then changes to
  `type="number"` shortly after focus. Wait for that change before typing so
  Formik stores a number. A visually correct string is otherwise submitted as
  `0` and rejected with HTTP 422.
- Before submission, inspect the request payload and confirm that
  `amount.value` is numeric and non-zero.
- Treat expense creation and receipt upload as separate operations. If Pleo
  reports that the expense was created but the receipt failed, do not submit
  the expense again. Open the created expense and retry only the receipt using
  the browser-native `File` method above.
- Confirm completion from the API responses and the detail view: the expense
  creation should succeed, the receipt request should return success, and the
  receipt should appear as uploaded.
- Avoid typing ISO dates into the browser's native date widget: segment-based
  input can silently produce another date. Compare the ISO receipt date with
  Pleo's `getExpenseAllowedFrom` value and submit the later date directly.

## Example data

Use fictional names and identifiers in documentation, skills, code examples,
and test fixtures. Never copy real people's names, attendee tokens, email
addresses, or account identifiers from receipts or live Pleo responses into
these materials. Use clearly fictional examples such as `Alice Example` and
`alice-example`, and label them as fictional when helpful. This rule does not
apply to actual receipt preparation or expense submission, which must retain
accurate data.
