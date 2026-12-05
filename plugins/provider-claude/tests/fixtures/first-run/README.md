The original first-run fixtures are reconstructed screen excerpts, not raw PTY captures.
`theme-separated.txt` is a structural regression variant of `theme.txt`: it inserts
a blank separator and substitutes U+2713 for U+2714. The retained Windows screenshot
shows a blank separator but does not establish exact whitespace or glyph encoding.
Both marker variants are deliberate parser inputs, not claims about captured bytes.

`login-separated-wrapped.txt` and `bypass-separated.txt` are structural variants
of the original excerpts. They exercise blank separators and indented option
continuations; they are not raw captures of the installer regression.
