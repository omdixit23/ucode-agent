# Third-party notices

ucode adapts logic from the following open-source project.

## opencode

Used in `src/tools/fuzzy.js` (the fallback matchers an edit tries when its
text is not in the file as written), `src/core/window.js` (the anchored
summary template), `src/core/provider.js` (the context-overflow and
transient-error patterns, and tool-name repair), `src/tools/shell.js` (long
output saved to a file and previewed), `src/ui/screen.js` and `src/core/loop.js`
(a message sent mid-turn joins it, the answer to a tool call cut off at the
length limit, and the ask_user tool's wording), `src/core/context.js` (reading
AGENTS.md, or CLAUDE.md where there is none) and `src/tools/web.js` (read_url's
limits: http(s) only, no credentials, redirects checked, 5 MB, 30 seconds).

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
