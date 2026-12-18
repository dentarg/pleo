# Pleo expense CLI

This CLI lists Pleo attendees, categories, countries, and projects; creates an
out-of-pocket expense; and uploads its PDF or PNG receipts without navigating
the Pleo UI. It uses the authenticated host browser only to obtain a
short-lived Pleo session; credentials are neither requested nor stored. Its
temporary authentication tab opens in the background, so the CLI does not
steal browser focus.

Install dependencies:

```sh
npm install
```

List the available attendee, category, country, and project tokens:

```sh
./pleo attendees
./pleo categories
./pleo countries
./pleo projects
```

List the 10 most recent expenses and their review status:

```sh
./pleo recent
./pleo recent --limit 25
./pleo recent --json
```

The listing includes the expense date, merchant, amount, transaction status,
review status, and whether a receipt is uploaded or missing. Totals are grouped
by review status and currency. The receipt total counts expenses with an
uploaded receipt, not individual attachment files. JSON output includes both
the expenses and grouped totals. Reimbursement payouts are labelled as such
and show `Not applicable` instead of a receipt status. The current approved
balance that Pleo still owes you is shown separately as awaiting payout.

Name receipts using the category and project tokens:

```text
YYYY-MM-DD_MERCHANT_AMOUNT_CURRENCY_CATEGORY_PROJECT_COUNTRY[_attendees=TOKEN+TOKEN][_COMMENT].{pdf,png}
```

For example:

```text
2026-01-15_Example_Transit_42_EUR_category-token_project-token_DE.pdf
```

Preview an expense without creating it:

```sh
./pleo expense \
  2026-01-15_Example_Transit_42_EUR_category-token_project-token_DE.pdf
```

Create it after reviewing the preview:

```sh
./pleo expense \
  2026-01-15_Example_Transit_42_EUR_category-token_project-token_DE.pdf \
  bank-statement.pdf \
  --submit
```

List available employees and saved external contacts, then repeat `--attendee`
for each person to include (the examples use fictional names):

```sh
./pleo attendees
./pleo attendees --json
./pleo expense receipt.pdf --attendee alice-example --attendee bob-sample
```

Use tokens from the listing or quote a person's name. Ambiguous names and
unknown attendees are rejected; duplicate selections are included only once.
The listing includes each person's type and company to distinguish contacts
with the same name. The dry run shows all selected names before submission.
Only explicitly selected people are included, so select yourself too when
appropriate. Creating new external contacts is not supported.

For per-expense attendees in a directory, add `_attendees=` after the country,
join tokens from `./pleo attendees` with `+`, and put the description after it:

```text
2026-12-18_Cafe_42_SEK_external__se_attendees=alice-example+bob-sample_Team_dinner.pdf
2026-12-18_Cafe_42_SEK_external__se_attendees=alice-example+bob-sample_2.png
```

`./pleo expense DIRECTORY` resolves each primary receipt's attendees and note
independently. Supporting files must repeat the same attendee segment in the
same order, excluding the description. Omit the attendee segment when none are
specified; existing filenames still work. Explicit `--attendee` options replace
filename attendees and apply to every group in a directory.

The first file is the primary receipt and supplies filename metadata. Country
is required. The optional comment becomes the expense note; underscores in it
are converted to spaces. `--note` overrides the filename comment.

For an expense without a project, leave the project segment empty. The two
adjacent underscores between the category and country are required:

```text
2026-01-15_Example_Transit_42_EUR_category-token__DE.pdf
```

Any additional PDF or PNG files are uploaded as supporting documents on the
same expense. PNG files must provide all receipt metadata through their
filename or CLI overrides; unlike PDFs, their contents are not scanned for
text.

To process a directory, name supporting files after their primary receipt with
consecutive suffixes starting at `_2`. PDF and PNG formats may be mixed:

```text
2026-01-15_Example_Transit_42_EUR_category-token_project-token_DE_Client_dinner.pdf
2026-01-15_Example_Transit_42_EUR_category-token_project-token_DE_2.png
2026-01-15_Example_Transit_42_EUR_category-token_project-token_DE_3.pdf
```

Supporting filenames normally omit the primary receipt's comment. When
comments distinguish primary receipts with otherwise-identical metadata,
repeat the complete comment before the supporting number, for example
`..._Internet_outbound_2.png`. A comment-free supporting filename is rejected
when it could belong to more than one primary receipt.

Preview or submit every receipt group in the directory:

```sh
./pleo expense receipts/
./pleo expense receipts/ --submit
```

Every directory run also writes `pleo-expenses.csv` inside that directory.
Each row contains the numeric amount, purchase date, current receipt-submission
date, an empty paid date, and a description combining the merchant, expense
note, verified original non-SEK amount, and resolved attendee names. For example,
using fictional names: `Example Cafe — Team dinner — AUD 105.00 — Attendees:
Alice Example and Bob Sample`. The numeric Amount column remains the claim amount.
Direct receipt-file runs do not create a CSV.

Store verified original amounts in `pleo-receipts.json` beside the receipts,
keyed by the exact primary filename:

```json
{
  "2026-12-18_Cafe_733.17_SEK_external__se_Team_dinner.pdf": {
    "originalAmount": 105,
    "originalCurrency": "AUD"
  }
}
```

The preparation skill writes this metadata after reconciliation. Update its keys
when renaming primary receipts. Missing entries omit the original amount from
the CSV; invalid amounts or currency codes stop processing. Metadata only adds
context to summaries and CSV descriptions; it never changes the submitted
amount, currency, or expense note.

To have Claude Code or Codex analyze, reconcile, and rename an unprepared
receipt directory first, invoke the repository skill with the directory path:

```text
# Claude Code
/prepare-pleo-receipts receipts/

# Codex
$prepare-pleo-receipts receipts/
```

The skill resolves attendee names from original filenames and preserves the
remaining descriptive text as the expense note, omitting dates, merchant names,
and other metadata already captured in expense fields. It uses the actual
charged SEK amount in filenames, groups card slips and statements with their primary
receipts, and validates the directory without submitting expenses.

The directory scan rejects unrecognized receipt names, orphaned supporting
files, and gaps in the supporting-file sequence before creating any expenses.

Use `--merchant`, `--date`, `--amount`, `--currency`, `--category`, or
`--project` when a receipt needs an override. `--country` accepts a token from
`./pleo countries` and requires an exact match. `--json` gives
machine-readable output for listings and expense results.

Submission uses a deterministic idempotency key derived from the primary
receipt bytes to make retries safe. Expense creation and each receipt upload
are checked separately; an upload error reports the created expense ID and how
many receipt files succeeded so the expense is not submitted twice.
