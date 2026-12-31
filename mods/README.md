# mods/

Checkouts of mod repositories for local development. Git ignores everything here except this note.

One checkout per mod, in a directory of any name (`mods/<id>`, ID from its `mod.json`):

```sh
git clone https://github.com/<owner>/tinkerglass-mod-<id> mods/<id>
```

A checkout whose `mod.json` sits directly in `mods/` works too. `mods-external/`, their folder until 0.5.0, is still read, but deprecated.

```sh
pnpm tg dev build                              # compile; errors, ELF check, size budget
pnpm tg dev push <id> --yes --no-boot-start    # install on the goggles; a restart brings back the stock ones
pnpm tg web                                    # the app with these checkouts in its catalogue
pnpm tg dev check [<id>...]                    # static N3/G3 compatibility check
```

Without an Android NDK the checkouts are not built. Details: [docs/dev.md](../docs/dev.md#local-mod-checkouts),
[docs/mods.md](../docs/mods.md).
