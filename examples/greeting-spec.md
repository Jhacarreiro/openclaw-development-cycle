# Welcome banner

## Purpose
Show a useful greeting when a customer opens the home page.

## Actors
A visitor, signed in or anonymous, using a supported browser.

## Behaviors
### Named visitor
Use the display name after trimming surrounding whitespace.
### Anonymous visitor
Show a neutral greeting for a missing profile or an empty name.

## Constraints
Use the existing profile. The greeting must be plain text and work offline.
Do not change public APIs or add dependencies.

## Dependencies
The existing local profile and home page renderer.

## Acceptance
- [AC-1] MUST display "Hello Ada!" for a display name of " Ada ".
- [AC-2] MUST display "Hello!" when the display name is missing or blank.
- [AC-3] SHOULD preserve the current typography.

Satisfaction Target: 0.90
