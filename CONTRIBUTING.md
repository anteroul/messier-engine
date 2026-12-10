# Contributing to Messier

Thanks for wanting to help. This page covers the agreement every contributor signs first, then how to send a
change.

## Sign the contributor licence agreement first

Messier is owned and licensed by Antero Lindell. So that it can keep being licensed, and sold, as one piece of
software, **every contributor signs the Individual Contributor Licence Agreement (ICLA) before any of their work is
merged.**

- **How to sign:** <!-- TODO: where the ICLA is and how to return it (e.g. "Email antero.lindell@… for a copy, sign it and send it back", or a link to the document). -->
- You sign once. The ICLA covers everything you contribute afterwards, and the contributions you made before you
  signed.
- A pull request from someone who hasn't signed stays open, unmerged, until they have. Nothing is merged on the
  promise of signing later.
- If your employer or a client has rights in what you write (an employment contract often gives them that), make
  sure you're allowed to sign before you do. If you're not sure, ask first.

Only contribute work you have the right to give: your own, or code whose licence allows it to be included under the
terms below. Don't copy in third-party code whose terms conflict with them. If your change includes anything you
didn't write yourself (a snippet from elsewhere, generated code you didn't review closely), say so in the pull
request.

## The licence

Messier is licensed under the [PolyForm Shield License 1.0.0](LICENSE), with the additional permissions in
[LICENSE-EXCEPTIONS.md](LICENSE-EXCEPTIONS.md) for games and other works made with it. Versions up to and including
0.4.0 were released under the MIT License. Pull requests don't change these files or the `license` field in
`package.json`.

## Sending a change

1. **Talk first about anything big.** Open an issue before a new feature or a large refactor, so we can agree on
   the approach before you put in the work. Small fixes can go straight to a pull request.
2. **Branch from `main`** and keep a pull request to one subject. `main` keeps a linear history, and each commit
   should build and pass the tests on its own.
3. **Follow [AGENTS.md](AGENTS.md).** It's written for AI coding agents and for people alike. It explains the
   engine's architecture, the invariants that cause silent rendering bugs when broken, and the steps for common
   tasks (a component, a render pass, a shader variant, an example project).
4. **Verify your change.** Development uses the Nix flake (`nix develop` gives Node 22 and npm). Run, in order of
   cost:
   - `npm run typecheck`
   - `npm run build`
   - the tests: `nix develop .#tests -c sh -c 'cd tests && npm install && npm test'`. The render and UI tests need
     a Vulkan-capable GPU. After renderer, shader or editor changes, look at the images they write to `tests/.out/`.

   Say in the pull request which of these you ran, and quote any failure you couldn't fix.
5. **Record user-visible changes.** Add a line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) (Added /
   Changed / Fixed / Removed) in the same commit. Don't change the version number: releases do that.
6. **Match the code around you**: TypeScript strict, 2-space indent, single quotes, trailing commas, lines of
   about 140 characters, and comments that say why rather than what. The engine's only runtime dependency is
   Rapier; adding another needs a strong reason and a licence that allows bundling it into games.

Pull requests are checked by CodeQL. A change that introduces an alert at error level, or a high-severity security
alert, can't be merged until the alert is fixed.

## Reporting bugs and security problems

Report bugs in the issue tracker with steps to reproduce, what you expected and what happened, plus your browser,
GPU and operating system for anything visual. Report a security problem privately instead of in a public issue:
use the repository's **Security → Report a vulnerability**, or email the maintainer.
