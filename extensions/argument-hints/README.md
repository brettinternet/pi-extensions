# Argument Hints

Completes the options of skills and prompt templates from the `argument-hint` in their frontmatter.

```yaml
argument-hint: '[item] [--delivery auto|merge|pr] [--parallel N] [--wait]'
```

- Type `-` or press `Tab` after a space to list the options not used yet.
- After an option with choices, press `Tab` or start typing to pick one.
- Works inside other commands: `/loop 10 /skill:name --`.

Edits to a hint apply at once.
