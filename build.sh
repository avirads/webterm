#!/bin/sh
# Build the self-contained terminal UI served by ttyd --index.
#   src/shell.html + vendor/xterm* + src/app.css + src/app.js -> dist/index.html
set -eu
cd "$(dirname "$0")"

python3 - "$@" <<'PY'
import pathlib
import sys

root = pathlib.Path('.')
out_path = pathlib.Path('dist/index.html')
out_path.parent.mkdir(parents=True, exist_ok=True)

xterm_css = (root / 'vendor/xterm.css').read_text()
app_css = (root / 'src/app.css').read_text()
parts = ['vendor/xterm.js', 'vendor/xterm-addon-fit.js',
         'vendor/xterm-addon-web-links.js', 'src/app.js']
js = '\n;\n'.join((root / p).read_text() for p in parts)

for blob, name in ((xterm_css, 'xterm.css'), (app_css, 'app.css'), (js, 'javascript')):
    low = blob.lower()
    if '</style' in low or '</script' in low:
        sys.exit('error: %s contains a closing tag, inlining would break' % name)

shell = (root / 'src/shell.html').read_text()
html = (shell
        .replace('/*__XTERM_CSS__*/', xterm_css)
        .replace('/*__APP_CSS__*/', app_css)
        .replace('/*__JS__*/', js))

out_path.write_text(html)
print('built %s (%d bytes)' % (out_path, len(html)))
PY
