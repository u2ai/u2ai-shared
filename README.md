# u2ai-shared

The common base of the house of U2AI.

The house is many packages — `u2ai-webdev`, `u2ai-server`, `u2ai-images`, `u2ai-subagent`,
`u2ai-measurer`, `u2ai-decomposer` — and every one of them needs the same things: the
sandbox of Code Mode, the shared memory between a parent and a worker, the frames of the
protocol, the RAM-FS, the parser of the formats, the catalogue of the tools, the law of the
house.

Those things used to live in `src/shared/` of every package, **byte for byte the same**.
One change in one package and the copies had to be made by hand, in six places at once,
and a copy that was forgotten was a divergence nobody noticed until a run broke.

This package is the **one place** where they live now.

## What is in it

| Layer | What it holds |
|---|---|
| `src/code/` | **Code Mode**: the sandbox where a program of the model runs, the bridge to the tools, the libraries, the cache of the programs, the repair of a failed program, the virtual file system |
| `src/memory/` | **The memory of the house**: the shared block between a parent and a worker, the frames of the protocol, the transport of the worker |
| `src/fs/` | **The file systems**: the RAM-FS, the shared byte cache, the block of memory, the access as a facility of Code Mode |
| `src/formats/` | **The parser of the house**: JSON, JSON5, JSON6, JSOX, TOON, YAML |
| `src/tools/` | **The catalogue of the tools** that mean the same in every package |
| `src/house/` | **The law of the house**: where a run puts what it makes, and the contract of the project |
| `src/media/` | **The rule of the data URLs**: how a picture or a document reaches the model, and the words about it |
| `src/utils/` | The small things: the log of the bridges |

## How a package uses it

The package declares the dependency and imports the modules by their name:

```json
{
  "dependencies": {
    "@u2ai/shared": "file:../u2ai-shared"
  }
}
```

```js
import { CODE_MODE_LIMITS, runCodeModeWorker } from '@u2ai/shared/code-mode';
import { createSharedBlock, readSharedBlock } from '@u2ai/shared/shared';
import { createFrame, bytesFrame } from '@u2ai/shared/protocol';
import { createRamdiskFileSystem } from '@u2ai/shared/ramdisk';
```

In the house the packages live next to each other in `submodules/`, and the dependency is
linked into `node_modules` as a **junction** — the way `@u2ai/subagent` is already linked
into `u2ai-webdev`, `u2ai-server` and `u2ai-images`. The script that does it:

```sh
node scripts/link-packages.mjs
```

## The dependencies of the shared package

The shared package needs **five** packages to work: the parsers of the formats —
`@toon-format/toon`, `json-6`, `json5`, `jsox`, `yaml`.

Everything else is **optional** and loaded lazily, and the facade says honestly what it
does not have:

| Library | What it gives |
|---|---|
| `canvas` | the drawing of a picture from a program |
| `sharp` | the reading and the resizing of a picture |
| `pixelmatch`, `pngjs` | the comparison of two pictures |
| `culori` | the colours and their spaces |
| `ml-matrix`, `gl-matrix` | the matrices and the vectors |
| `openvector` | the tracing of a raster into a vector |
| `@imagemagick/magick-wasm` | the wasm of ImageMagick |
| `@stdlib/math-base-special-*` | the special functions of the mathematics |

The dependencies of the shared package are taken from the packages of the house, which
already have them — a junction in `node_modules`, the same way the packages take each
other. The script is idempotent, and it never takes the same dependency from two
packages: two copies of one library is the lesson the house already paid with the data
URLs.

```sh
node scripts/link-deps.mjs
```

## The rule of the move

**Only the module that is the same in every package moves.** The module that carries the
business of the package stays in the package:

- `agent/code-mode.js` — the **tool**, the note and the **formula of the budget** of the
  package. The sandbox moves; the budget of the role does not. `u2ai-measurer` and
  `u2ai-decomposer` have their own budget, and it stays theirs.
- `agent/tools.js` — the tools of the package. The common catalogue moves; the tools of
  the package do not.
- `agent/worker.js` — the worker of the package and its tools.
- `access/facility.js` of `u2ai-subagent` — the sub-agent does not open the files of the
  project by itself, it works on the primitives of `access/fs.js`, and its rules of the
  paths are its own.

## The safety net

The copy is the way the house has always worked, and a package that cannot resolve the
dependency yet must still run. So `scripts/sync-shared.mjs` puts the body of a module back
where the old copy was — and it **fails** when the copy has a difference that is not
written down in the script.

**Every difference of a package must be written down.** A difference that is not written
down is a difference the sync does not know about, and a silent replacement is not a small
thing: it changes the budget of a turn, and the budget of a turn costs money.

## The checks

```sh
npm run check          # every file of the package is parsed
npm test               # the tests of the shared package
npm run check:house    # the tests of every package of the house
npm run check:imports  # every import of the shared package names what it has
npm run check:paths    # every relative import of the house points at a file that is there
```

The two last checks exist because a path is not enough: an import of a name that the
shared package does not export is a `SyntaxError` at the moment the module is loaded — and
the module is loaded by the test, not by the eye.

## Runtime

Node.js >= 26, ESM, without an SDK.

## License

MIT
