---
description: "Read and summarize a local Zotero collection, compare paper evidence, and develop research proposals from the Research panel."
kind: "package-bundle"
---

# @deepseek-ai/dsh-research-workspace

English | [中文](README.zh.md)

## Summary

Add Research to a local DSH profile to browse a Zotero collection, read source-linked paper summaries, and save observations to a topic. Compare published evaluation conditions, choose a candidate idea, and edit its experiment proposal. The bundle is opt-in and uses the model selected in a writable Session for generation.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Add the research workspace bundle to a local Web or Desktop profile. Open Zotero Desktop on the Host and enable its Local API. Open Research from the DSH sidebar, choose a personal Collection, and sync it. Later updates use the same sync action. Zotero retains the bibliography and original files. DSH stores the imported catalog, extracted pages, reading notes, summary revisions, research topics, and job records.

For a built checkout, link the bundle to the Web profile from the repository root.

```sh
dsh plugin --profile web add "link:$PWD/packages/experimental/research-workspace"
dsh --profile web
```

The Literature and Topics tabs stay visible while you scroll the current view. Returning to a view restores its scroll position.

Open a paper to read its original and inspect source-linked summaries. Use the same page controls for the original PDF and selectable text. Highlight a passage from the text, save an observation to a topic, or discuss the passage in a Session. Source references identify the exact PDF version and physical page. The library can reopen the last viewed paper and page. A stored page remains readable after the original PDF is replaced.

Select a live Session for model-backed work. Summarize up to 50 selected papers per batch by default. Generation runs one item at a time, and pausing stops the next item from starting. Resume work interrupted by a Host restart from the job list with a live Session. Retry failed items from the same job.

Choose up to 12 papers per comparison by default. When current text is unavailable, review the paused job’s offline copies or metadata before resuming. Historical citations supply only their saved quotations. Each generated revision lists the sources used and any omitted passages. Editing a proposal keeps draft-wide citations and the citations of unchanged sections in its Markdown appendix. Earlier revisions remain available.

The job list keeps every active, paused, interrupted and failed job alongside the 40 most recent completed jobs.

To look beyond the collection, enter a query in the topic's related-work search. DSH sends only that query to the configured web search provider and saves the returned links and available snippets to the topic. Treat those snippets as leads for further reading. Verified PDF references identify passages from the local collection.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The [bundle patch](cordis.patch.yml) adds one `research-workspace` row. Its [Host service](src/index.ts) owns state and job settlement. The [Zotero connector](src/literature.ts) queries the Host's loopback Local API and extracts page text with PDF.js. A PDF digest binds each retained extraction to the bytes Zotero supplied. The [generation code](src/generate.ts) checks citation locations against the passages supplied to the model.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Profiles and bundles](../../boot/app-boot/README.md#profiles) · [Right sidebar navigation](../../../docs/subsystems/sidebar-right.md)

-----

<a id="model-experience"></a>
## Model Experience

### Research generation

#### What the model sees

Auxiliary calls with purpose `research-workspace` receive the task instructions and the captured materials for the requested summary, comparison, or proposal. Materials can include paper metadata, extracted passages, a research question, researcher notes, and saved public search results. The selected writable Session retains the exact model input and raw result in its log.

#### Token effect

Generation uses separate billed model calls. Long papers can use multiple review calls and one synthesis call. Configured limits bound prompt bytes and generated tokens per call.

#### KV Cache effect

Research calls use their own task inputs. The associated Session's conversation prompt and tool list do not change when a job runs.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Synchronization covers one personal Zotero Collection and its descendants. Zotero Desktop serves the catalog and original attachments from the Host. Remote-access principals cannot open the research workspace.
- PDF.js extracts the text layer. Scanned pages and image-only tables can have no extracts. The original PDF requires access to that exact version in Zotero.
- Experiment proposals describe evaluation plans. Execution and metric collection are outside this bundle's scope.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
