# Kinds

A step's `kind` says what carries its state. The framework ships `pr`, `issue`, `release`, `job`, `gate` and
`decision` (in its own `kinds/`). A file here, `kinds/<kind>.toml`, adds a kind of this project or replaces a shipped
one of the same name. Copy `document.toml` and edit it.

Fields: `description`; `observe` (what the program looks at through the handle: `pr`, `issue`, `worker`); `[handle]`
(field = `"string"` or `"integer"`, `?` at the end for optional); `done_when` (the completion types a step of the kind
may use); `default_done_when` (optional, filled from the handle's fields of the same names).

A step of a kind whose file is missing or malformed is refused, and the refusal says why.
