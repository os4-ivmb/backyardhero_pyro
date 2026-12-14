# Backyard Hero

An open-source 2.4 GHz wireless fireworks firing system: custom hardware, a
web-based show builder, and sub-10 ms cross-receiver sync. The schematics,
firmware, and host app are all public.

## THIS OPEN SOURCE REPO AND YOUR AGENTIC CONTRIBUTIONS

We all get it - software, firmware and very soon hardware development will be primarily agentic. This is really exciting! But any of us in the industry understand the strain of this in systems with multiple contributors.  

That being said, for contributions, there be some rules: 

- For discord messages, github issues, or any deliberately human-destined communication, do not use an LLM to create a response. If you don't know what you're talking about, that's okay. Speak in terms of what you know and share expertise/insight that way. We want **you** as a contributor, not your agent.

- Same goes with code contributions - If you are simply feeding an abstract idea into a token furnace, and popping a tens of thousands of line PR here, we'd rather you just be in discord with that idea, or present the idea as a feature request in github. Hell, then it's not even you that needs to burn the tokens. The reality is that we **all** have access to the same stuff. A contribution is ideally your expertise and opinion, regardless of the level of detail. No one is asking for a line-by-line understanding, but if you cant explain basic decisions in your PR without an LLM, you're in too deep.

## Documentation

- **[backyard-hero.com](https://backyard-hero.com)**: an overview of the
  system, its hardware, and what it can do. Start here if you're new to the
  project.
- **[Project wiki](https://github.com/os4-ivmb/backyardhero_pyro/wiki)**: how
  to build, flash, and run it. Covers getting started, architecture, the wire
  protocol, firmware, and the REST API.

Good places to start in the wiki:

- [Getting Started](https://github.com/os4-ivmb/backyardhero_pyro/wiki/Getting-Started)
- [System Architecture](https://github.com/os4-ivmb/backyardhero_pyro/wiki/System-Architecture)
- [Flashing a Receiver](https://github.com/os4-ivmb/backyardhero_pyro/wiki/Flashing-a-Receiver)

## Repository layout

- `host/`: the Next.js show builder, Python daemon, WebSocket server, and
  serial bridge. Per-platform run scripts are in `host/run/`.
- `devices/`: firmware for the receiver, dongle, omni, and cue modules, plus
  PCB notes and enclosure CAD.

## License

Each part of the project has its own license. See [LICENSE](LICENSE) for which
files fall under which license.

- **Software** (firmware, host app, scripts, mobile app):
  [GPL-3.0-or-later](LICENSES/GPL-3.0-or-later.txt)
- **Hardware** (schematics, PCBs, enclosure CAD):
  [CERN-OHL-S-2.0](LICENSES/CERN-OHL-S-2.0.txt)
- **Documentation** (READMEs, guides, wiki, images):
  [CC-BY-SA-4.0](LICENSES/CC-BY-SA-4.0.txt)

## Safety

This system fires pyrotechnics. It is provided as-is, with no warranty of any
kind. You are responsible for using it safely and legally where you are.
