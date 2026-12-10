# AIOSON - Gemini CLI

Neste checkout, desenvolva o próprio framework diretamente, sem ativar agentes ou avançar o workflow do AIOSON. Para melhorias, siga `.agents/skills/improve/SKILL.md`.

## Initialization
- Read `.aioson/config.md`
- Check `.aioson/context/project.context.md`
- If missing, run `aios-setup`

## Commands
Use command files in `.gemini/commands/` that point to the same agents in `.aioson/agents/`.
- Include `aios-ux-ui` for frontend design specification when UI quality is critical.
- Include `aios-neo` when you want an overview of the project state and guidance on which agent to use next.
- Include `aios-deyvin` when you want to continue recent work, inspect what changed, or implement a small slice together.
- `aios-pair` remains as a compatibility alias.

<!-- AIOSON:BEGIN -->
> Managed by AIOSON — edits inside this block will be overwritten on `aioson update`. Put project-specific rules above or below this block.

# AIOSON - Gemini CLI

## Initialization
- Read `.aioson/config.md`
- Check `.aioson/context/project.context.md`
- If missing, run `aios-setup`

## Commands
Use command files in `.gemini/commands/` that point to the same agents in `.aioson/agents/`.
- Include `aios-ux-ui` for frontend design specification when UI quality is critical.
- Include `aios-neo` when you want an overview of the project state and guidance on which agent to use next.
- Include `aios-deyvin` when you want to continue recent work, inspect what changed, or implement a small slice together.
- `aios-pair` remains as a compatibility alias.
<!-- AIOSON:END -->
