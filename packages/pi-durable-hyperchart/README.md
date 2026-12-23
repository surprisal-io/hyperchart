# @surprisal/pi-durable-hyperchart

Pi Durable backend for [Hyperchart](https://github.com/surprisal-io/hyperchart).

Runs Hyperchart `agent()` states on top of `@earendil-works/pi-durable` (`Harness` + `Conversation`), keeping Hyperchart's journal as the authoritative workflow log while reusing Pi Durable's durable conversations, tools, hooks, usage tracking, and persistence — either standalone (`MemoryStorage`, `SqliteStorage`, `JsonlStorage`) or embedded inside a Pi Roam host `Harness`.
