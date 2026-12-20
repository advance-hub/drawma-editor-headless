# Web Workers

Run the packaged example to check background text segmentation and regular-expression search in a browser. Use an HTTP server so module workers can load.

```sh
pnpm example:workers
pnpm exec esbuild --servedir=.build-workers --serve=127.0.0.1:8000
```

Visit [localhost:8000](http://localhost:8000/). The page segments `Hello 42`, replaces the digits with `17`, checks that a stale result is rejected, and undoes the change. Both workers should load successfully.

## Bundle with an existing app

The [build example](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/build-workers.ts) resolves the installed browser entry and bundles three ESM files. Copy the script into a project that has esbuild and the [packed editor](../start/index.md) installed. Run `node examples/build-workers.ts src/app.ts static` in that project.

Keep `regex.worker.js` and `text-index.worker.js` beside the module that creates the workers. If your bundler hashes filenames, update worker URLs as part of the build. Deploy the generated license folder alongside the scripts.
