# Installing bee

bee is a command-line coding agent. You need **Node.js 20.10 or newer** (22 or 24 LTS recommended) and at
least one model: a local one through [Ollama](https://ollama.com), or Claude with an Anthropic API key.

## 1. Install

**The latest release** (recommended):

```bash
npm install -g https://github.com/ysrgozudeli/bee/releases/latest/download/bee.tgz
```

**A specific version**: every [release](https://github.com/ysrgozudeli/bee/releases) has the package
attached as `bee-<version>.tgz`:

```bash
npm install -g https://github.com/ysrgozudeli/bee/releases/download/v0.2.1/bee-0.2.1.tgz
```

**From source** (to change bee, or to run unreleased work):

```bash
git clone https://github.com/ysrgozudeli/bee.git
cd bee
npm install
npm run install:local     # checks, builds and installs `bee` globally (a copy; run it again to update)
```

Instead of `install:local`, `npm link` makes the global `bee` follow your checkout, and
`npm run dev -- <args>` runs it without installing anything.

Check it worked (in a new terminal):

```bash
bee --version
```

On Windows, install [Git for Windows](https://git-scm.com/download/win) too: bee then runs commands in Git
Bash, where the commands models write work much better than in `cmd.exe`.

## 2. Give it a model

### Claude (cloud)

```bash
export ANTHROPIC_API_KEY=sk-ant-...      # PowerShell: $env:ANTHROPIC_API_KEY = "sk-ant-..."
bee --model claude-sonnet
```

The built-in aliases are `claude-haiku`, `claude-sonnet` and `claude-opus`.

### Local models (Ollama)

The built-in local aliases expect two Ollama models with a 16k context window. Create them once:

```bash
ollama pull qwen3:4b
printf 'FROM qwen3:4b\nPARAMETER num_ctx 16384\n' > Modelfile
ollama create qwen3-4b-16k -f Modelfile

ollama pull qwen2.5-coder:3b
printf 'FROM qwen2.5-coder:3b\nPARAMETER num_ctx 16384\n' > Modelfile
ollama create qwen2.5-coder-16k -f Modelfile
```

Then `bee --model qwen3-4b`. Other servers (llama.cpp, vLLM, LM Studio, a machine on your network) work
through any OpenAI-compatible endpoint: add them in `~/.bee/config.json` (see
[Configuration](../README.md#configuration)).

## 3. First run

```bash
bee init        # writes ~/.bee/config.json; set "model" there to your default
bee doctor      # shows config sources, which providers are reachable, and the tools
cd your-project
bee             # interactive session in this folder
```

Or one task without the session: `bee "fix the failing test in calc.test.js"`. Inside the session, `/help`
lists the commands. [The beginner's guide](BEGINNER-GUIDE.md) explains what happens on each turn.

## Updating and removing

```bash
npm install -g https://github.com/ysrgozudeli/bee/releases/latest/download/bee.tgz   # update
npm uninstall -g bee                                                               # remove
```

Your settings and saved conversations live in `~/.bee/` and are kept when you update or uninstall.

## For maintainers: making a release

```bash
npm version 0.3.0 --no-git-tag-version   # the CLI reads its version from package.json
git commit -am "Release 0.3.0"
git tag -a v0.3.0 -m "bee 0.3.0"
git push origin main --follow-tags
```

The [Release workflow](../.github/workflows/release.yml) checks that the tag matches `package.json`, runs
the checks, and publishes a GitHub release with `bee-0.3.0.tgz` and `bee.tgz` (the "latest" download)
attached. [CI](../.github/workflows/ci.yml) runs `npm run check` on Linux, Windows and macOS for every push
and pull request.
