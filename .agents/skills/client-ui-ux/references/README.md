# UI design system

This directory holds dsh-cowork's reusable UI design rules, component constraints, geometry standards and review method, plus the current product UI facts. Design rules do not describe any one screen's current implementation and do not keep one-off migration history; product facts record only the current screen entry points.

## What this directory answers

| Question | Document |
|---|---|
| How are colour, material, style ownership and the executable style guard defined? | [styling.md](./styling.md) |
| Which shared controls exist, and when do I reuse or add one? | [components.md](./components.md) |
| How do I choose radii, nested contours and elevated surfaces? | [geometry.md](./geometry.md) |
| What must a UI change inspect, and which evidence does it owe? | [review.md](./review.md) |
| How do I judge alignment, spacing, density, states and geometry in review? | [review-cases.md](./review-cases.md) |
| Where are the current product screens, code entry points and verification commands? | [cowork-ui.md](./cowork-ui.md) |

## Boundaries

- Except for the product facts in `cowork-ui.md`, the rules and cases here stay runtime-neutral: they do not record concrete runtime token names, component implementations, or migration history.
- Current rendered facts, runtime theme bindings and product screen entry points belong to [cowork-ui.md](./cowork-ui.md) and the source.
- One feature's design intent belongs to [docs/plan/v0.2/design/](../../../../docs/plan/v0.2/design/README.md).
- Historical execution records and source research do not enter this directory and are not acceptance evidence for the current state.

Start a UI change from the [client-ui-ux](../SKILL.md) skill; load [responsive-ui](../../responsive-ui/SKILL.md) when handling width, touch and narrow screens.
