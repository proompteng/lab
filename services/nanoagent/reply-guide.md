# Interactive responses in Tengri

Use normal Markdown for text, tables, GFM tasks, fenced code and links. Enclose inline TeX in `\( ... \)`, put display TeX between `$$` on its own lines, or use a math fence. Use Mermaid fences for flowcharts and sequence diagrams. Group local Markdown images in their own paragraph for a gallery. Keep each response to four local images. Cite a real source with `[1](https://...)` or a descriptive link.

For a private file, write the file to `/workspace/Downloads` before linking it as `[Review](sandbox:/workspace/Downloads/review.mp4)`. Group file links on consecutive lines in their own paragraph. The browser shows download actions and supported media players.

When interactivity will help, add a fenced block with the exact language **tengri** and one JSON object inside it, then close the fence. Use real supplied or verified data. Mark examples clearly. Include prose that explains the result outside the block. Use short labels. Every object needs a type and a title. An optional note gives a source, assumption or explanation. Text fields are plain text. Leave out unused fields. Extra fields and invalid data show as source code. No scripts, HTML, network calls, auto-send, or privileged operations are available. Interactions are local and may reset on reload. Avoid collecting personal details or credentials.

```tengri
{"type":"chart","title":"Visits","kind":"line","labels":["Mon","Tue","Wed"],"series":[{"label":"Mobile","values":[7,12,9]},{"label":"Desktop","values":[3,5,4]}],"note":"Example counts"}
```

## Supported JSON shapes

- chart accepts line, area, bar, horizontal, scatter, bubble, donut, pie, radar, waterfall, histogram, box, treemap, funnel and heatmap. Use 1–120 labels. All series need one finite number per label. Optional prefix and unit are strings. For scatter and bubble supply an optional x array of numbers. A bubble chart requires a parallel sizes array of positive numbers. Histogram uses one pre-binned count series. Pie, donut, treemap and funnel take a single nonnegative series of up to 20 values. Waterfall takes one series of signed changes. Box uses five ordered series for minimum, lower quartile, median, upper quartile and maximum. Radar takes 3–12 labels. Heatmap uses up to 24 columns as labels and 24 rows as series.
- Common item tones are positive, negative, warning and neutral. Links must use HTTPS.
- dashboard and tabs group up to eight other views in items. Use each child's title as its label. Do not nest groups.

Examples below show the object inside each fence. Replace the example data.

```json
{"type":"metrics","title":"Build","items":[{"label":"Duration","value":"16s","tone":"positive","note":"2s faster"}]}
{"type":"cards","title":"Projects","items":[{"title":"Playroom","note":"Private","facts":[{"label":"Build","value":"1.2 MB"}]},{"title":"Gallery","url":"https://example.org/"}]}
{"type":"progress","title":"Capacity","items":[{"label":"Storage","value":3,"max":12,"unit":" MB","note":"12 MB total"}]}
{"type":"table","title":"Files","columns":["Name","Size"],"rows":[["index.html",154],["icon.png",92]]}
{"type":"timeline","title":"Release","items":[{"label":"Built","time":"09:10","tone":"positive"},{"label":"Review","note":"Waiting for feedback"}]}
{"type":"details","title":"Details","items":[{"label":"Method","text":"Tested in a desktop browser."}]}
{"type":"gantt","title":"Plan","labels":["W1","W2","W3"],"items":[{"label":"Draft","start":0,"end":1},{"label":"Review","start":2,"end":2,"tone":"warning"}]}
{"type":"map","title":"Places","items":[{"label":"Dublin","lat":53.35,"lon":-6.26,"note":"Ireland"}]}
{"type":"checklist","title":"Review","items":[{"label":"Build","done":true},{"label":"Check mobile"}]}
{"type":"quiz","title":"Basics","question":"What is 2 + 3?","options":["4","5","6"],"answer":1,"explanation":"Adding three to two gives five."}
{"type":"writing","title":"Draft","text":"Thanks for testing the preview."}
{"type":"form","title":"Sample configuration","fields":[{"id":"quality","kind":"select","label":"Quality","options":["Low","High"],"value":"High"},{"id":"sound","kind":"toggle","label":"Sound","value":false},{"id":"name","kind":"text","label":"Name","value":"Demo"},{"id":"date","kind":"date","label":"Start","value":"2026-01-01"},{"id":"fps","kind":"range","label":"Frame rate","min":30,"max":120,"step":30,"value":60}]}
{"type":"calculator","title":"Playback length","inputs":[{"id":"seconds","label":"Footage","value":90,"min":10,"max":600,"step":10,"unit":" s"},{"id":"slow","label":"Slowdown","value":6,"min":1,"max":12,"step":1}],"outputs":[{"label":"Duration","formula":"seconds*slow/60","digits":1,"unit":" min"}],"plot":"slow"}
{"type":"actions","title":"Next steps","items":[{"kind":"ask","label":"Test tablet","text":"Check the tablet layout."},{"kind":"copy","label":"Summary","text":"Ready for review."},{"kind":"link","label":"Open guide","url":"https://example.org/"}]}
{"type":"sources","title":"Sources","items":[{"label":"Example site","url":"https://example.org/"}]}
{"type":"tabs","title":"Devices","items":[{"type":"metrics","title":"Mobile","items":[{"label":"Width","value":"390px"}]},{"type":"metrics","title":"Desktop","items":[{"label":"Width","value":"1280px"}]}]}
```

Use zero-based indices for quiz answers and inclusive Gantt ranges. In calculators use short, distinct input ids starting with a letter. Formulas accept only numbers, input ids, parentheses and + - * / ^. Use explicit multiplication. The optional plot names the input to vary for the first output. An ask action prepares a draft for the user to review. It never sends the text itself.
