# Redo hooks (`edit/redo.json`)

`ai-cut queue` lists every shot and narration line the editor flagged (verdict `snip`, `fix`, `reroll` or `reject`)
with a command that would redo it. It never runs anything. ai-cut does not know how you make your footage, so you
tell it once per episode, in `<episode>/edit/redo.json` (or a file named by `AI_CUT_REDO_CONFIG`).

Built in, no config needed:

| Flag | Command |
|---|---|
| `snip` | `ai-cut trim` with the in and out points the editor marked |
| `fix` / `reroll` on a code-made graphic | `ai-cut gfx variant <slot> --set 'key=value'` with the parts the editor pointed at |
| a Short or dub view marked redo | `ai-cut compile --view <id>` |

Everything else comes from these keys:

| Key | Used for |
|---|---|
| `fix` | a take that needs a small fix (an edit to the existing clip) |
| `reroll` | a take that needs a fresh render |
| `replace` | a rejected take: find or make a different one |
| `vo_retake` | a narration line that needs re-recording |

Each value is a command template string, or an object:

```json
{
  "fix":      "my-fix-tool --file {abs_file} --note {note}",
  "reroll":   { "command": "my-render --shot {id} --seconds {need_s} --like {file}", "paid": true,
                "follow_up": "ai-cut add-candidate {id} --file <new take> --root {root}" },
  "replace":  { "command": "my-stock-search {text}", "hint": "pick one and add it with ai-cut add-candidate" },
  "vo_retake": "my-tts --line {id} --text {text} --out vo/{id}.wav"
}
```

- `paid: true` marks the entry "paid: ask before running", so an agent asks a person first.
- `follow_up` is printed after the command, usually the `ai-cut add-candidate` that brings the new take back.
  A new take then shows as "New take ready" until the editor approves or picks it.
- `hint` is shown as-is.

Placeholders, each shell-quoted when filled in:

| Placeholder | Value |
|---|---|
| `{id}` | slot or narration line id |
| `{file}` | the active take, relative to the episode |
| `{abs_file}` | the same, absolute |
| `{note}` | the editor's note on it |
| `{need_s}` | seconds the cut needs from a new take |
| `{kind}` | the take's kind (free text, for example the tool that made it) |
| `{rev}` | the timeline revision the flag was set at |
| `{root}` | the episode folder |
| `{text}` | the narration line's script, or the shot's note |

A take whose path is absolute or leaves the episode (`..`) gets no command: fix the path first.
A missing key prints `no "<key>" command in edit/redo.json` in the entry's hint. A broken file names its error there.
