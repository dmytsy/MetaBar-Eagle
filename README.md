# MetaBar Eagle

An in-browser viewer for tabular metabarcoding datasets (AMF; SSU, ITS, LSU; GUARD format): table, map and charts.

Files never leave your browser. Everything is read and computed locally; nothing is stored.

Opens `.tsv`, `.csv`, `.txt`, `.gz`, `.zip` (also `.qza` / `.qzv`) and folders.

## Run

Any static server (ES modules do not load from `file://`):

```sh
python -m http.server 8000
```

GitHub Pages: deploy from branch `main`, folder `/ (root)`. No build step.

## Third-party

[fflate](https://github.com/101arrowz/fflate) 0.8.2 (MIT), [Leaflet](https://leafletjs.com) 1.9.4 (BSD-2),
map tiles © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.

## AI disclosure

The code was written with the help of Claude Code (Claude Opus 5.5) and reviewed by the maintainer.
