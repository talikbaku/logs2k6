# Accessibility

logs2k6 should be usable by everyone, including people who use screen readers, magnifiers, high contrast, or only a keyboard. This file says what works today, what does not yet, and how to tell me about a barrier.

## Supported environments

| Part | What to expect |
|---|---|
| Command line | Works in any terminal and with terminal screen readers (VoiceOver, NVDA, Orca). Commands have `--help`. Errors are short plain sentences and usually say where to look next. |
| Terminal output | Plain text, no colour codes, no spinners or animations. |
| `load.report.md` | Plain Markdown with headings and tables: works with screen readers in any Markdown viewer, editor or GitHub. |
| `load.js` | A plain k6 script with comments; endpoints in one readable data table. |
| Documentation | Markdown on GitHub, with headings, lists and tables; code blocks for commands. |

## Known limitations

- Not yet tested with a screen reader.
- Colour contrast and screen-reader behaviour of the documentation on GitHub are not checked by this project.
- The generated k6 script inherits the accessibility of the k6 CLI and its summary output, which this project does not control.

## Report a barrier

Open an [accessibility issue](https://github.com/talikbaku/logs2k6/issues/new?template=accessibility.yml) and say what you tried, your setup (assistive technology, browser, OS) and where it failed. If the form is hard to use, open a regular issue and write the same details in plain text — a report does not need to be polished. Accessibility bugs are treated like any other bug and get priority over new features.

Last reviewed: 2026-11-26.
