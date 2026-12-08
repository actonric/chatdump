# chatdump (Richard's fork)

Read `FORK.md` first. It covers the branches (new work on `chat-files`, builds from `actonric-build`),
what the fork adds, the undocumented service endpoints it uses, the Mac/PC standby design, and how to build
and install on each machine.

- Never open or install the official chatdump release on a machine that runs this fork.
- Run `npm test` before merging `chat-files` into `actonric-build`.
- Format with Biome (`npx biome format --write <files>`), never Prettier: Prettier rewrites whole files.
