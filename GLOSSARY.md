# Wincontainer Console

The language for the console that administers Wincontainer instances across Windows PCs, and for the devices and boundary it uses.

## Language

**Wincontainer**:
The standard Windows desktop application that manages containers on a PC through a loopback-only local API.
_Avoid_: server, backend, daemon, node

**Console**:
The administrator-facing application that observes and controls **Wincontainer** on one or more **Devices**.
_Avoid_: dashboard, portal, frontend, UI

**Device**:
A Windows PC whose **Wincontainer** the **Console** can operate. The PC running the **Console** is also a **Device**.
_Avoid_: host, node, machine, server, target, box

**Local Device**:
The built-in **Device** for the PC running the **Console**, reached directly over loopback without a **Companion Agent** and labelled "This PC".
_Avoid_: local machine, localhost, default device, local host

**Remote Device**:
A **Device** reached over the network through its **Companion Agent**.
_Avoid_: remote host, remote machine, agent device, remote node

**Companion Agent**:
A per-user background process on a **Remote Device**, running as the same Windows user as **Wincontainer**, that exposes an HTTPS and token-protected endpoint and forwards requests to Wincontainer's loopback API.
_Avoid_: agent service, Windows service, relay, bridge, daemon, tunnel, node agent

**Console Gateway**:
The loopback-only local component on the **Console**'s PC that owns the **Device Registry** and performs HTTPS traffic to **Remote Devices** on the **Console**'s behalf.
_Avoid_: local relay, local agent service, local proxy, backend

**Device Registry**:
The **Console**'s durable record of the **Devices** it can operate: the built-in **Local Device** plus each paired **Remote Device** with its name, address, identity, and **Device Token**.
_Avoid_: device list, device inventory, device catalog

**Pairing**:
The one-time enrollment of a **Remote Device** into the **Device Registry**, exchanging a short-lived **Pairing Code** for the **Device**'s identity and a **Device Token**.
_Avoid_: registration, linking, setup, onboarding

**Pairing Code**:
A single-use, short-lived code shown on a **Remote Device** and entered in the **Console** to authorize its **Pairing**.
_Avoid_: password, invite code, secret key

**Device Token**:
A revocable secret issued during **Pairing** that authenticates the **Console** to one **Remote Device**; only one token per **Remote Device** is active at a time.
_Avoid_: API key, agent password, bearer secret

**Device-Local Feature**:
A **Console** capability that depends on the user session, filesystem, or runtime of one **Device** rather than on Wincontainer's API, such as image builds from a Dockerfile, folder browsing, runtime process statistics, or container configuration files. In this version, **Device-Local Features** are available only on the **Local Device**.
_Avoid_: local-only feature, host feature, unsupported feature

**Active Device**:
The single **Device** whose state the **Console** is currently showing and acting on.
_Avoid_: selected device, current host, focused device, target device, current machine

**Fixture Mode**:
An explicit, opt-in **Console** mode that shows synthetic sample data without contacting any **Wincontainer**.
_Avoid_: demo mode, mock mode, offline mode, fallback mode
