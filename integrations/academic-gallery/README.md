# Academic Gallery

English | [中文](README.zh.md)

Academic Gallery adds a sidebar panel to DeepSeek Harness Desktop and Web. Search imported papers in the panel and open their interactive tutorials in the browser.

## Enable the plugin

Academic Gallery `0.1.2` supports DSH `0.2.3-alpha.3` and the `0.3.x` line starting with `0.3.0-rc.1`. If the Desktop profile already links to this directory, restart Desktop to load the updated plugin. For a new installation, quit Desktop and run the bundled `dsh` command from the DSH repository after initializing the Desktop profile.

```sh
dsh plugin --profile desktop add "link:$PWD/integrations/academic-gallery"
```

Reopen Desktop. A separate Web profile can install the same bundle using `dsh plugin --profile web add`.

## Import a paper

Run the tutorial's normal checks and production build. Import the finished project from the DSH repository.

```sh
node integrations/academic-gallery/import.mjs /path/to/tutorial_output \
  --source 'https://arxiv.org/abs/2005.14165v4' \
  --english-title 'Language Models are Few-Shot Learners'
```

The importer uses `outlines.json` for the title and slide count of a PaperSkill project. For other static builds, pass `--title`. Pass `--summary` to add a description. It copies `dist/` with its relative assets and uses `dist/thumbnails/cover.jpg` when present. It does not execute build scripts.

The catalog and static files live in `$DSH_HOME/academic-gallery`, or `~/.dsh/academic-gallery` by default. arXiv versions and PDF/abstract URLs for the same identifier share one entry. DOI URLs share a case-insensitive identifier. Other sources use the normalized URL. Reimporting the same paper updates the card and retains previous static revisions. Refresh the panel to pick up imports made while it is open. The panel reports damaged entries and still lists readable papers. Reimport the affected tutorial with its original source URL to restore its card.

Only the owner can list the library. The browser opens the tutorial via a separate loopback reader with a per-launch URL token. The reader allows bundled scripts, styles and assets. Its content policy blocks external data loaders such as live Bilibili metadata.

## Review stored revisions

Run `node integrations/academic-gallery/storage.mjs` to list damaged entries, total bytes and the size of each revision. `current` lists cards using that revision. `previous` lists known historical links. Older imports may have no recorded link to a card.

Removing a revision permanently deletes its assets and breaks reader tabs that still use it. Close those tabs first. To remove one unused revision, pass its full digest twice with `node integrations/academic-gallery/storage.mjs --remove <digest> --confirm <digest>`. Removal stops if any card is damaged or still uses the revision. Imports never remove old revisions automatically.

## Validate the importer

```sh
node --test integrations/academic-gallery/library.test.mjs
```
