# Product

<!-- impeccable:product-schema 1 -->

## Platform

adaptive

## Users

Hardware designers using Boardx alongside 嘉立创 EDA on Windows. The main Boardx window commonly occupies roughly one third of the screen in a side-by-side workflow.

## Product Purpose

Boardx is a local-first hardware design workspace for organizing projects and sessions, conversing with an AI agent, and advancing schematic and PCB design alongside 嘉立创 EDA.

## Positioning

Boardx combines an AI design conversation with the user's bound 嘉立创 EDA project, local project workspace, and verifiable design workflow in one desktop workbench.

## Operating Context

The user works in a Windows desktop environment with Boardx beside 嘉立创 EDA. They switch among projects and design sessions, send instructions to an AI agent, inspect tool activity and results, manage model/network/application settings, and review schematic history and project design memory. The Boardx window is frequently narrow because EDA occupies most of the display.

## Capabilities and Constraints

- Desktop application built with Tauri, React, Rust, and Pi Runtime.
- Project/session workspace, conversational agent, model and application settings, research/network settings, schematic history/review, and project design memory.
- Existing product name and identity: Boardx.
- Preserve current product behavior and existing functional workflows during visual redesign.
- Confirmed visual constraint for this work: retain an IDE-style dark workspace while redesigning the full UI.
- Confirmed target context: prioritize a narrow desktop window around one third of the screen, with the existing project and session workflows remaining accessible.

## Brand Commitments

The product is named Boardx. The user chose to retain the dark IDE-workbench character while redesigning the UI.

## Evidence on Hand

- Existing implementation and workflows in `src/App.tsx`, `src/App.css`, `src/index.css`, and supporting React components.
- Existing brand and application assets in `src/assets/` and `src-tauri/icons/`.
- No supplied customer evidence or product metrics are available; do not invent claims.

## Product Principles

- Keep the user's active project and EDA context clear.
- Make the AI conversation and its real tool outcomes easy to follow.
- Preserve access to important controls in the narrow side-by-side desktop window.
- Keep project data local and make design changes inspectable and recoverable.

## Accessibility & Inclusion

Maintain keyboard-visible focus, readable contrast, responsive text scaling, and operable controls in narrow window sizes.
