# Quick start

Make one edit, undo it, and run a browser demo from the same checkout. You'll need Node.js 24 or newer and pnpm 10.33.0.

**[Noncommercial use only](https://github.com/advance-hub/drawma-editor-headless/blob/main/LICENSE)**. You can study, modify and share the editor and its examples for noncommercial purposes. Commercial products, internal business tools and client projects are prohibited, even if users pay nothing.

```sh
git clone https://github.com/advance-hub/drawma-editor-headless.git
cd drawma-editor-headless
pnpm install --frozen-lockfile
pnpm example
pnpm docs:build
pnpm docs:preview
```

## What just happened?

The first command after installation ran [examples/basic.ts](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/basic.ts). It opened a paragraph containing `Hello`, kept the first five characters, and appended `!`. Undo and redo produced three lines in your terminal.

```text
Hello!
Hello
Hello!
```

Visit [localhost:4173](http://localhost:4173/drawma-editor-headless/) to try the [playground](../#playground). Open **Operations**, then edit a word. Switch to **Snapshot** to see the complete document. The download button saves JSON to your device.

## Use it in a separate app

This preview is available from source. Create a local tarball in this checkout.

```sh
pnpm pack:local
```

In your app, replace the path below with the path to the resulting archive.

```sh
pnpm add /path/to/drawma-editor-headless-0.1.0.tgz
```

The package includes ESM modules and declarations. You can now import `DocumentEngine` and `DocumentSession` from `@drawma/editor-headless`. For the optional React binding, supply React 19 in your app.
