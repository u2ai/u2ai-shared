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
| `src/fs/` | **The file systems**: the RAM-FS, the shared byte cache, the block of memory, the rules of the paths, the files, the commands, the backends (disk and memory), the access as a facility of Code Mode |
| `src/remote/` | **The machines of the user, over SSH**: the connection (the parameters of `~/.ssh/config`, the agent or the key, the key of the host), the files over SFTP and the commands over an exec channel as a **backend of the access**, the tunnel of a port, the mount of a directory |
| `src/acp/` | **The protocol of the agent**: the protocol, the session, the server, the rights, the terminal, the tools, the proxy, the house |
| `src/assets/` | **The store of the house**: the blobs, the database, the paths, the tags, the auto-tags, the tools |
| `src/media/` | **The media**: the size of a picture, APNG, the animation, the facade of the media for a program (pictures, animations and video through WebCodecs), the recording of a page in the Ego browser (CDP screencast into WebM/GIF), the exceptional vision review (`review_media` with `openai/gpt-6.3-astra`), the rule of the data URLs, the words about the pictures |
| `src/tui/` | **The shell of the house**: the state of the dashboard, the render, the application — the best version of them, the one of the webdev |
| `src/model/` | **The models**: the profiles (the limits of the cards of the vendors) and the references to them |
| `src/cli/` | **The CLI**: the protocol of the output, the clean text, the state of the input |
| `src/openai/` | **The API**: the transport, the parser of SSE, the chat, the completions, the journal, the log, **the request body of the Responses API, the reader of the answer, the reducer of the stream, the client of the text models and the chain of the models** |
| `src/formats/` | **The parser of the house**: JSON, JSON5, JSON6, JSOX, TOON, YAML |
| `src/tools/` | **The catalogue of the tools** that mean the same in every package |
| `src/house/` | **The law of the house**: where a run puts what it makes, and the contract of the project |
| `src/utils/` | The small things: the log of the bridges |
| `src/config/` | The merging of the config |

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

The shared package needs the parsers of the formats — `@toon-format/toon`, `lossless-json5`,
`lossless-json6`, `jsox`, `yaml` — and the compilers of Code Mode — `@danielx/civet`,
`coffeescript`, `typescript` 7.1+ and `assemblyscript`.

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
| `ssh2`, `node-ssh` | the machines of the user over SSH (`@u2ai/shared/remote`) |

The dependencies of the shared package are taken from the packages of the house, which
already have them — a junction in `node_modules`, the same way the packages take each
other. The script is idempotent, and it never takes the same dependency from two
packages: two copies of one library is the lesson the house already paid with the data
URLs.

```sh
node scripts/link-deps.mjs
```

> An `npm install` in this package re-creates the junctions of the dependencies from the
> relative paths of the lockfile, and those paths were written from another view of the
> tree. When a dependency answers `ERR_MODULE_NOT_FOUND` after an install, delete the
> broken junctions in `node_modules` and run `node scripts/link-deps.mjs` again.

## The remote machines

`@u2ai/shared/remote` reaches another machine over the SSH the user already has — the same
`~/.ssh/config`, the same keys and agent, the same `known_hosts`. The access of the house
does not know how the disk is reached, so a remote machine is the **same access** with two
other backends:

```js
import { createSshAccess } from '@u2ai/shared/remote';

const access = await createSshAccess({ host: '192.168.0.200' }, { root: '/home/u2re-dev/TestDir' });
await access.fs.writeText('notes/todo.md', '# todo');      // SFTP, atomic, inside the root
const answer = await access.exec.run('uname', ['-srm']);    // an exec channel, quoted for POSIX
await access.close();
```

The rules of the paths, the limits, the refusal of the secret files and the atomic write
are the code of `src/fs/` — nothing is re-implemented for the network; the paths are POSIX
(`path.posix`) even when the process runs on Windows. A port of the remote machine is
opened here with `openSshTunnel`, and a directory of it is mounted as a directory (or a
disk) of this one with `mountRemote` when `sshfs` or `rclone` is installed. `node:vfs` is
not an answer for this: its providers are synchronous, and a file system over a network
cannot be.

## The rule of the move

**Only the module that is the same in every package moves.** The module that carries the
business of the package stays in the package:

- `agent/code-mode.js` — the **tool**, the note and the **formula of the budget** of the
  package. The sandbox moves; the budget of the role does not. `u2ai-measurer` and
  `u2ai-decomposer` have their own budget, and it stays theirs (`readShare`,
  `writeCurve`).
- `agent/tools.js` — the tools of the package. The common catalogue moves; the tools of
  the package do not.
- `agent/worker.js` — the worker of the package and its tools.
- `tui/cli.js` and `tui/worker-client.js` — the entry of the CLI and the path of the
  worker of the package.
- `agent/paths.js` — **the words of the refusal are the language of the package**. The
  rules of the paths are the law of the house, and they live in `fs/paths.js`.
- `openai/http.js` and `openai/chat.js` of the server — **they moved to the shared package**:
  the error of the API, the normalization of the base URL, the headers, the delay of the retry
  and the fields the gateway refuses are the same in every package of the house, and they
  were written out in six of them. The same goes for the request body of the Responses API,
  the reader of the answer, the reducer of the stream, the client of the text models and the
  chain of the models: `src/openai/` is now the one place where the house talks to the API.
- `openai/client.js` of the webdev and the decomposer — the client stays theirs, because the
  webdev pins the channel of the schema by the profile of the model and the decomposer has
  the route of the batch. The parts they share — the request body, the answer, the error —
  come from here.
- `access/fs.js` of the sub-agent — the sub-agent does not open the files of the project
  by itself; it works on the primitives of its own `access/fs.js`.
- `config/parser.js` of the measurer and the decomposer — it is bound to the `defaults.js`
  and the `constants.js` of its package.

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
npm run check:imports  # every import names what it has, and every relative import points at a file that is there
npm run check:paths    # the same, for the paths of the packages
npm run duplicates     # how many copies the house still keeps
```

The last checks exist because «the path is there» is not enough: an import of a name
that the shared package does not export is a `SyntaxError` at the moment the module is
loaded — and the module is loaded by the test, not by the eye. And the duplicates are the
measure of the work: the house kept **122** copies, and it keeps **one** now.
shared package does not export is a `SyntaxError` at the moment the module is loaded — and
the module is loaded by the test, not by the eye.

## Runtime

Node.js >= 26, ESM, without an SDK.

## License

MIT
