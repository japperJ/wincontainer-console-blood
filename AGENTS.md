This repository contains a Blood package (`package.blood` + `.blood` files) and a .NET 10 C# Companion Agent host (`WincontainerConsole.slnx`, `src/`, `tests/`).

Blood package:
- Run `blood guide` for syntax/laws, `blood guide std` for typed stdlib signatures, and `blood guide list` for all topics.
- Run `blood check` and `blood test` after edits (both auto-sync disk).

Companion Agent host:
- Run `dotnet build WincontainerConsole.slnx` and `dotnet test WincontainerConsole.slnx` after edits.
- See `docs/companion-agent.md` for CLI/config/state contracts and self-contained single-file publish notes.
