# Academic Gallery

Academic Gallery adds a sidebar panel to DeepSeek Harness Desktop and Web.
The panel searches imported papers and opens their interactive tutorials in
the browser.

## Enable the plugin

Academic Gallery `0.1.1` targets DSH `0.2.3-alpha.3`. Quit Desktop before adding it to the initialized Desktop profile. From the DSH repository, run the bundled Desktop `dsh` command:

```sh
dsh plugin --profile desktop add "link:$PWD/integrations/academic-gallery"
```

Reopen Desktop. A separate Web profile can install the same bundle using
`dsh plugin --profile web add`.

## Import a paper

Run the tutorial's normal checks and production build. From the DSH
repository, import the finished project:

```sh
node integrations/academic-gallery/import.mjs /path/to/tutorial_output \
  --source 'https://arxiv.org/abs/2005.14165v4' \
  --english-title 'Language Models are Few-Shot Learners'
```

The importer uses `outlines.json` for the title and slide count of a
PaperSkill project. For other static builds, pass `--title`. Pass `--summary`
to add a description. It copies `dist/` with its relative assets and uses
`dist/thumbnails/cover.jpg` when present. It does not execute build scripts.

The catalog and static files live in `$DSH_HOME/academic-gallery`, or
`~/.dsh/academic-gallery` by default. ArXiv versions and PDF/abstract URLs
for the same identifier share one entry. DOI URLs share a case-insensitive
identifier. Other sources use the normalized URL. Reimporting the
same paper updates the card. Previous static revisions remain available to
reader tabs until the Harness host stops. Refresh the panel to pick up
imports made while it is open.

Only the owner can list the library. The browser opens the tutorial via a
separate loopback reader with a per-launch URL token. The reader allows
bundled scripts, styles and assets. External data loaders such as live
Bilibili metadata are outside the reader's content policy.

## Validate the importer

```sh
node --test integrations/academic-gallery/library.test.mjs
```
