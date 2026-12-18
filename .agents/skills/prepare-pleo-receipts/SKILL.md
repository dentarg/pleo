---
name: prepare-pleo-receipts
description: Analyze, reconcile, group, and rename PDF or PNG receipts in a directory for this repository's Pleo expense CLI. Use when a user supplies a receipt directory that must be prepared or checked before `./pleo expense DIRECTORY`; do not use this skill to submit expenses unless submission is separately requested.
---

# Prepare Pleo Receipts

Prepare the directory supplied by the user so `./pleo expense DIRECTORY` can
process every expense group. Treat the first directory in the request as the
target. Ask for a path only when none can be inferred.

Read the repository's `AGENTS.md` and preserve all receipt contents. This task
authorizes renaming receipt files and writing the verified metadata described
below, not changing receipt bytes or submitting expenses.

## Inspect

1. Confirm the target directory and inventory every file before renaming.
2. Obtain valid tokens with `./pleo attendees`, `./pleo categories`,
   `./pleo countries`, and `./pleo projects`. If live lookup is unavailable,
   use a recent saved export only when its origin is clear, and report that
   live token validation remains pending.
3. Check for `pdftotext`, `pdftoppm`, and `tesseract`. Report missing tools;
   install them only when the user and environment authorize installation.
   Debian/Ubuntu packages are `poppler-utils` and `tesseract-ocr`.
4. Extract embedded PDF text with `pdftotext -layout`. For scanned PDFs, render
   bounded images with `pdftoppm -scale-to 2400`, then OCR them. OCR PNG files
   directly. Visually inspect the source whenever OCR leaves the date, merchant,
   amount, VAT, or currency ambiguous.

For each expense, identify and cross-check:

- merchant and merchant country;
- receipt or service date;
- original amount and currency;
- VAT amount or rate;
- actual amount charged in SEK;
- suitable category and project tokens;
- attendee names and the expense description from original filenames;
- all receipt, card-slip, and statement files belonging to the same charge.

Use the merchant receipt date rather than a later bank posting date. Prefer a
settled bank-card charge for the SEK amount, followed by an exact SEK amount on
the merchant receipt. Include card fees, tips, discounts, or credits so the
filename equals the amount actually charged. Never put the foreign-currency
total in the filename and label it SEK. If no exact SEK charge is available,
stop and ask the user instead of estimating an exchange rate.

## Original filenames: attendees and description

Read the original filenames before renaming, including supporting documents.
Match attendee names against `./pleo attendees`, using full names or clearly
unique first names and accounting for spaces, underscores, hyphens, and accents.
Prefer full-name matches before shorter names. Use receipt context to distinguish
a person from a merchant or other descriptive text; a name match alone is not
evidence that a merchant or receipt addressee attended. If an intended attendee
is ambiguous or missing from the catalog, ask the user rather than choosing a
person or silently dropping the name. Do not automatically add the submitter.

Remove resolved attendee names and metadata already represented in the target
filename (such as date, merchant, amount, and currency). Remove repeated values
also when their formatting differs, such as a written date versus an ISO date
or merchant words separated by underscores. Keep only additional context in
the expense description, such as purpose, location, and user annotations. If
nothing remains, omit the comment instead of repeating metadata. The CSV
already prefixes the note with the merchant, so the note must not repeat it.
Strip only obvious generated filename boilerplate, file extensions, and separators; do not invent a description or discard unfamiliar
text. Combine complementary annotations from supporting files without repeating
them. Keep conflicting attendee or description annotations unresolved until
clarified. On already prepared filenames, preserve explicit attendees and any
additional context in the comment, but remove redundant metadata from the
comment as well. Do not interpret token fragments as prose.

Using fictional names, `2026-12-18 Cafe Team dinner Alice Example Bob Sample.pdf`
supplies the attendee tokens `alice-example` and `bob-sample` when the catalog confirms
those people. If the receipt confirms that date and merchant `Cafe`, the
description is just `Team dinner`. Encode that description as
`Team_dinner` in the optional comment; the CLI uses it as the expense note and
includes it in the CSV description.

## Rename and group

Use this primary filename format:

```text
YYYY-MM-DD_MERCHANT_AMOUNT_SEK_CATEGORY_PROJECT_COUNTRY[_attendees=TOKEN+TOKEN][_COMMENT].{pdf,png}
```

Use readable ASCII merchant names with words separated by underscores. Keep the
expense country as the two-letter country token, even though the amount is SEK.
When attendees are present, add `_attendees=` after the country, followed by
deduplicated catalog tokens in sorted order joined with `+`. Omit this segment
when no attendees are identified. Place the description after the attendees as
the optional comment. Each primary receipt carries its own attendees so the
entire directory can be processed together without `--attendee` overrides.
Use the primary receipt as the unsuffixed file. Rename supporting files to the
same metadata stem, including the identical attendee segment but excluding
any optional comment, with consecutive `_2`, `_3`, and later suffixes. Prefer
the itemized or tax receipt as primary and use card slips and bank screenshots as supporting files.

If separate expenses have identical metadata, distinguish their primary files
with descriptive comments. For these groups only, repeat the complete comment
in each supporting filename before `_2`, `_3`, and later suffixes so the CLI
can identify the correct primary receipt.

Build and review a complete old-to-new mapping before applying any rename.
Reject duplicate destinations and do not overwrite files. Normalize `.PDF` and
`.PNG` extensions to lowercase while renaming.

## Preserve original amounts for CSV descriptions

After renaming, write `pleo-receipts.json` in the receipt directory. Key entries
by the exact final primary filename and store `originalAmount` as a positive
JSON number and `originalCurrency` as its uppercase ISO currency code. Use the
verified original charge, including merchant surcharges and discounts, not an
estimated conversion from SEK. If a folio covers multiple expenses, record only
the original amount allocated to that expense. Supporting files need no entry.
Preserve unrelated existing entries, and update keys when renaming receipts.

The CLI uses this metadata to include original non-SEK amounts in CSV
Descriptions, alongside the merchant, note, and resolved attendee names. The
claim amount remains the reconciled SEK amount. Do not duplicate this added
information in the filename comment or expense note.

## Validate

Run the bundled validator from the repository root:

```sh
node .agents/skills/prepare-pleo-receipts/scripts/validate-directory.mjs DIRECTORY
```

It must report that every expense group uses SEK and that supporting numbering
is valid. Also confirm every attendee, category, project, and country token
against the live or saved catalogs used during analysis.

When authenticated browser access is available, run `./pleo expense DIRECTORY`
without `--submit` or directory-wide `--attendee` overrides, and review every
resolved value, especially each group's attendee names and expense note. Check
the CSV descriptions include the verified original non-SEK amounts and attendees.
Never
add `--submit` unless the user explicitly requests submission after reviewing
the dry run.

Report the number of expense groups and files, any installed packages, and any
uncertainties. Call out reconciliations where the charged SEK amount differs
from the receipt total because of tips, fees, discounts, or credits.
