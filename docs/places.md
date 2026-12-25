# Places

A **place** is where sandboxes run. An admin adds them on the page under **Places**, **Add a place**: fill in the form, press **Test the connection**, save. Keys are typed there, stored encrypted, and never shown again. [Keys and tokens](keys.md) tells where to click to get each one. A new sandbox goes to the default place unless it asks for another.

| Place | Each sandbox is | You need | Tested on |
|---|---|---|---|
| Docker on this machine | a container | Docker | the real thing |
| [Docker over SSH](#a-machine-over-ssh-at-aws-or-at-home) | a container | a Linux machine with Docker | the real thing |
| [The same at AWS, on and off as needed](#let-it-start-and-stop-by-itself-aws) | a container | an EC2 machine, an access key | a stand-in |
| [Podman](#podman) | a container | rootful Podman | the real thing |
| [Kubernetes](#kubernetes) | a pod with a volume | a cluster that enforces network policies | the real thing |
| [Proxmox](#proxmox) | a virtual machine | a server, a template, an API token | a stand-in |
| [Docker Sandboxes](#docker-sandboxes) | a small virtual machine | a Docker account | a stand-in |
| [E2B](#e2b) | E2B's sandbox | an API key | a stand-in |
| [Daytona](#daytona) | Daytona's sandbox | an API key | a stand-in |
| [A machine without containers](#a-machine-without-containers) | a folder on it, **not isolated** | a Linux machine with sudo | a stand-in |
| [This computer](using.md#without-a-container) | a folder on it, **not isolated** | nothing | the real thing |

"A stand-in" means that the tests talk to a small copy of that service which we wrote from its documentation. Try such a place with something unimportant first.

What differs between them:

| Place | Stop keeps | Reset can keep the workspace | Only listed sites | GPUs |
|---|---|---|---|---|
| Docker, Docker over SSH | everything on disk | yes | yes | yes |
| Podman | everything on disk | yes | no | no |
| Kubernetes | the workspace | yes | no | no |
| Proxmox, Docker Sandboxes | everything on disk | no | no | no |
| E2B | everything, also memory | no | no | no |
| Daytona | everything on disk | no | no | no |
| A machine without containers | everything on disk | it cannot be reset | no | shared |

Every place but Docker offers only the network modes `open` and `off`, and Docker Sandboxes only `open`.

Docker places, here or over SSH, can also run a sandbox as [a full virtual machine](using.md#a-full-virtual-machine) when their machine has KVM. That was tested on this machine's Docker, not over SSH. Podman and Kubernetes places cannot yet.

## A machine over SSH, at AWS or at home

Every Linux machine that you can reach over SSH can be a place: AWS EC2, Google Cloud, Azure, Hetzner, or a computer at home.

1. Make the machine (for EC2: Ubuntu, amd64, at least 30 GB of disk) with an SSH key made only for this. Let its firewall (EC2: the *security group*) accept port 22 from this service's address only, and nothing else.
2. Install Docker on it and let the user use it: `sudo usermod -aG docker ubuntu`.
3. On the page, **Places**, **Add a place**, **Docker over SSH**: the address `ssh://ubuntu@<address>:22` and the private key. Press **Test the connection**, compare the host key with what the machine shows for `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, and save.

Do not give the machine an IAM role: sandboxes in Docker cannot ask for its keys, but an agent on a [machine without containers](#a-machine-without-containers) might.

### Let it start and stop by itself (AWS)

Choose **Is at AWS: turn it on and off as needed** in the same form, with the region, the instance ID and an access key. The machine then starts when a sandbox on it is started or deleted (some minutes), and stops when none has run for 15 minutes or what you choose. While it is off the place shows **Asleep** and you pay only for its disk. Listing sandboxes never starts it. It needs no Elastic IP. **Tested against a stand-in only.**

The access key belongs to an IAM user with this policy, after you gave the machine the tag `agentry-sandbox` = `yes`:

```json
{ "Version": "2012-10-17", "Statement": [
  { "Effect": "Allow", "Action": "ec2:DescribeInstances", "Resource": "*" },
  { "Effect": "Allow", "Action": ["ec2:StartInstances", "ec2:StopInstances"], "Resource": "arn:aws:ec2:*:*:instance/*",
    "Condition": { "StringEquals": { "aws:ResourceTag/agentry-sandbox": "yes" } } } ] }
```

Use the machine for this service only: it is stopped when no sandbox runs, whatever else runs on it. At other providers, and without this choice, the service does not start or stop the machine: it costs money until you stop it there, and its address must stay the same. While it is off, its sandboxes show **Can't be reached** and nothing is lost.

## Podman

A place of kind "Podman on this machine" uses the Podman of the system (rootful), because the rules that keep sandboxes away from your computer and network need root.

1. `sudo systemctl enable --now podman.socket`
2. Let the service use the socket `/run/podman/podman.sock` (it belongs to root; who may use it is as good as root).
3. **Places**, **Add a place**, **Podman on this machine**.

It works like Docker, with three differences: no "only these sites", no gVisor or GPUs, and sandboxes of the same owner can reach each other. The images `agentry-envd` and `agentry-network` must be downloadable or already there. Podman on another machine (over SSH) is not supported yet. `config`: optional `socket`.

## Kubernetes

A place of kind "Kubernetes" makes one pod and one volume for each sandbox. The cluster is yours; the service brings none.

1. `kubectl apply -f docs/kubernetes-access.yaml` makes the namespace `agentry-sandboxes` and an account that may work only there.
2. Make a kubeconfig for that account:

   ```sh
   ns=agentry-sandboxes
   token=$(kubectl -n $ns get secret agentry-sandbox-token -o jsonpath='{.data.token}' | base64 -d)
   kubectl config view --minify --flatten -o json \
     | jq --arg t "$token" '.users[0].user = {token: $t}' > agentry-kubeconfig.json
   ```
3. **Places**, **Add a place**, **Kubernetes**: paste that file. When the service itself runs in the cluster with this account, leave it empty.

- **The network plugin must enforce network policies** (Calico and Cilium do, some small clusters do not). Without that, sandboxes can reach your cluster and network.
- **Stop deletes the pod and keeps the workspace volume.** What was installed elsewhere goes; the template's packages and setup commands run again at the next start.
- A pod reserves its CPUs and memory on the cluster, so a sandbox that finds no room does not start.
- Nothing is published: the service reaches a sandbox through the cluster's API. A kubeconfig that starts a program to sign in (as those of some clouds do) is refused; use the account above.
- Kubernetes itself needs no KVM. For stronger isolation name a `runtime_class` your cluster has, such as gVisor or Kata (Kata needs KVM on the nodes).
- Network modes `open` and `off`. No GPUs. `config`: optional `namespace`, `storage_class`, `storage_gb`, `runtime_class`; secret `kubeconfig`.

## Proxmox

A place of kind "Proxmox" makes a virtual machine of its own for each sandbox, cloned from a template. **Tested against a stand-in only**, which checks requests against Proxmox's published API; try it on yours before you rely on it.

1. **Template** (Debian or Ubuntu, amd64), on the Proxmox host:

   ```sh
   wget https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-generic-amd64.qcow2
   virt-customize -a debian-12-generic-amd64.qcow2 --install qemu-guest-agent,iptables,git,sudo --truncate /etc/machine-id
   qm create 9000 --name agentry-template --cores 2 --memory 2048 --net0 virtio,bridge=vmbr0 --agent 1 --scsihw virtio-scsi-pci --serial0 socket --vga serial0
   qm set 9000 --scsi0 local-lvm:0,import-from=$PWD/debian-12-generic-amd64.qcow2 --ide2 local-lvm:cloudinit --boot order=scsi0
   qm resize 9000 scsi0 20G && qm template 9000
   ```
2. **Firewall:** turn it on under **Datacenter**, **Firewall**, **Options**. First add a rule that lets you in, or you lock yourself out. No sandbox is made without it: it keeps sandboxes away from your network.
3. **Token:** make a user and an API token for this only ([the commands](keys.md#proxmox)), with the privileges `VM.Audit VM.Clone VM.Allocate VM.PowerMgmt VM.Config.CPU VM.Config.Memory VM.Config.Network VM.Config.Options VM.Config.Cloudinit VM.GuestAgent.Audit VM.GuestAgent.FileRead` on a pool that holds the template, `Datastore.AllocateSpace` on the storage, `SDN.Use` on the bridge, and `Sys.Audit` on `/` (to see that the firewall is on).
4. **Places**, **Add a place**, **Proxmox**. Test it, compare the certificate's fingerprint with the one Proxmox shows for the node, and save.

The service must reach the machines' addresses on port 22; they get them by DHCP. Each has an SSH key of its own, and the service reads its host key through the guest agent, so it never trusts an unknown machine. Stop shuts the machine down and keeps its disk. Network modes `open` and `off`. No GPUs. Containers of Proxmox (LXC) are not used: its API cannot run programs in them. `config`: `url`, `node`, `template`, optional `storage`, `pool`; secret `token`.

## Docker Sandboxes

A place of kind "Docker Sandboxes" runs each sandbox in one of Docker's small virtual machines, through [Docker's Sandboxes API](https://docs.docker.com/sandboxes-api/authentication/), which Docker calls experimental. **Tested against a stand-in only, not yet with a real account:** run `AGENTRY_SANDBOX_TEST_DOCKER_USER=... AGENTRY_SANDBOX_TEST_DOCKER_TOKEN=... pnpm vitest run tests/docker-sbx.live.spec.ts` once with yours.

- **Sign in on the page:** your Docker user name and an [access token](https://app.docker.com/settings/personal-access-tokens). Nobody has to run `docker login`.
- **In Docker's cloud** (`mode: cloud`): nothing to install. The account needs an active cloud sandbox subscription, and the token must be allowed Cloud Sandboxes. Docker bills it to that account.
- **On this machine** (`mode: local`): install `sbx` first, [as below](#install-sbx-on-this-machine).
- Stop keeps files, not running programs. No GPUs.
- `config`: `mode`, optional `docker_username`, `kit`, `timeout_minutes` (cloud); secret `docker_pat`.

Every sandbox there is a virtual machine already, so there is no **Full VM** to choose. On a computer with KVM, [our own](using.md#a-full-virtual-machine) gives the same kind of wall without an account. Docker's cloud is for sandboxes that should not use your memory.

### Install sbx on this machine

"Docker Sandboxes (sbx) is not installed on this computer" means that **Where** is this machine and the program is missing. Choose Docker's cloud instead, or install it. On Ubuntu 24.04 or newer:

1. Install it, and let your user use KVM. The first line only adds Docker's package source.

   ```sh
   curl -fsSL https://get.docker.com | sudo REPO_ONLY=1 sh
   sudo apt install docker-sbx
   sudo usermod -aG kvm $USER
   newgrp kvm
   ```
2. In the same terminal, sign in and turn on its API. `sbx version` must say 0.56 or newer.

   ```sh
   sbx version
   sbx login
   sbx settings set platform.allowExperimentalFeatures true
   sbx settings set feature.runtime-backend true
   sbx daemon restart
   ```
3. Stop Agentry Sandbox and start it again from that terminal: one that already runs does not have the new group.
4. In the form, press **Test the connection**. User name and token may stay empty, since `sbx` is signed in.

For Windows, macOS and other Linux, see [Docker's page](https://docs.docker.com/sandboxes-cli/install/). It does not mention WSL2, and we have not tried it there.

## E2B

A place of kind "E2B (hosted)" runs sandboxes on [E2B](https://e2b.dev)'s hosted sandboxes instead of a machine you run. Add it under **Places** with an E2B API key and a template (an E2B template id or name, default `base`; E2B uses templates, so a sandbox template's `image` is refused). The key is stored encrypted and never returned.

- **Pause, not kill:** sandboxes are created with auto-pause. When E2B's timeout (`timeout_s`, default 3600) runs out the sandbox is paused with its files and memory kept, and the next request resumes it. While a sandbox is in use the service keeps pushing the timeout out. Stop pauses, start resumes, delete kills.
- **Reach:** envd is reached through E2B's shared sandbox host (`https://sandbox.e2b.app`) with the sandbox id and E2B's per-sandbox access token as headers. The token is kept sealed apart from the sandbox record and is never returned to a client.
- **Reset deletes all files:** E2B cannot keep a workspace across a reset (the sandbox is killed and a new one made), so a reset that asks to keep files answers 400 `invalid_request`; reset with `keep_workspace: false`. The place's `capabilities.keepFilesOnReset` is `false`.
- **Status is cached 15 s:** a relayed request does not ask E2B for the sandbox's state each time, so a sandbox E2B paused on its own is noticed up to 15 s late (the next call then resumes it). A 429, outage or timeout from E2B while starting answers 503 `place_unavailable` and leaves the sandbox as it was (not failed).
- **Changing the address:** an admin save that changes `api_url` or `sandbox_host` must send the API key again.
- **Limits are E2B's:** for example 10 running sandboxes on the Hobby plan; set the place's "most sandboxes running at once" to mirror them. A 429 from E2B surfaces as an error with its `Retry-After`; nothing retries in a loop.
- **Not available:** GPUs and CPU/memory settings (they come from the E2B template), and no host key to confirm. The shared setup copies DSH's runtime through envd, so the template must be Debian-like with glibc on amd64 (E2B's default is).
- `config`: `template`, optional `timeout_s`, `api_url`, `sandbox_host`; secret `api_key`.

## Daytona

A place of kind "Daytona" runs sandboxes on [Daytona](https://www.daytona.io)'s hosted sandboxes. Add it under **Places** with a Daytona API key; everything else is optional. The key is stored encrypted and never returned. **Tested against a stand-in for Daytona only, not yet with a real account:** run `AGENTRY_SANDBOX_TEST_DAYTONA_KEY=... pnpm vitest run tests/daytona.live.spec.ts` once with yours (it makes one sandbox and deletes it).

- **Image or snapshot:** a sandbox starts from `image` (default: this service's usual image), or from `snapshot`, a Daytona snapshot you prepared. Daytona must be able to download the image, so a private or local one does not work. A template's own `image` wins over both. With a snapshot, CPUs and memory come from it.
- **envd:** Daytona does not have it, so the service uploads it and starts it as root. The image must run as root or have `sudo` without a password, on amd64.
- **Stop keeps files, not memory:** Daytona stops a sandbox after `idle_minutes` (default 60) without use, also when this service is off. While one is in use or set to keep running, the service tells Daytona so.
- **Reach:** envd is reached at the sandbox's own preview address with its preview token, which is kept sealed and never returned. Other ports go through envd, so nothing is made public.
- **Reset deletes all files**, as at E2B: reset with `keep_workspace: false`. Changing `api_url` needs the API key again. Network modes are `open` and `off`. No GPUs.
- `config`: optional `image`, `snapshot`, `target` (region), `disk_gb`, `idle_minutes`, `api_url`; secret `api_key`.

## A machine without containers

A place of kind "Machine over SSH" runs sandboxes directly on a Linux machine, with no container. There is no isolation between sandboxes and the agent has the SSH user's sudo, so use it only for a machine you are happy to give agents.

- **Requirements:** Linux x86_64 or aarch64 with glibc, an SSH user with passwordless sudo (and no `requiretty` for that user), and `iptables` (and `ip6tables` when the machine has IPv6).
- **What Agentry writes:** `~/.agentry/bin` (the envd binary), `~/.agentry/sandboxes/<id>/` (its metadata, pid and log), the sandbox's workspace path (default `/workspace`, created and owned by the SSH user), `/opt/agentry/dsh` (the DSH runtime, shared by the machine's sandboxes, the previous one kept as `dsh.prev`), and per-sandbox firewall rules tagged `agentry-<id>`.
- **Who can reach envd:** the rules drop envd's port on every interface but loopback and reject loopback connections from every user but the SSH user (iptables `owner` match), so other local users cannot reach envd before it is initialised. The window before the first `/init` is what these rules cover. Once `/init` has set a token (verified on envd envd-v0.6.13, 2026-11-25), an unauthenticated `/init` is rejected with 401, and so are requests with another token.
- **Workspaces:** a sandbox's workspace must not exist yet; create refuses an existing directory, so a data volume or home directory can never be adopted or deleted. The driver creates it, owned by the SSH user, with a `.agentry-sandbox` marker holding the sandbox id. Delete removes the workspace only when it is named `sandbox-...` and its marker holds that sandbox's id; any other workspace is left in place (a warning is logged). Files that agents create elsewhere stay where they are.
- **Stop** ends envd and its whole session (setsid; everything the agent started under it) and then removes its firewall rules; if something survives SIGKILL the stop fails and the rules stay. Files and the workspace stay. A process that calls `setsid` (or `systemd-run`, a double fork into a new session) itself escapes the session and survives stop, so GPUs are not guaranteed to be free after a stop on this kind. **Delete** also removes the sandbox's `~/.agentry/sandboxes/<id>/` directory and, per the rule above, its workspace; the binary in `~/.agentry/bin` is kept.
- A place of this kind cannot reset a sandbox. GPUs are shared (`CUDA_VISIBLE_DEVICES` narrows what a sandbox sees).
- Not covered by the tests, so check on your machine: `use_pty` or `requiretty` in sudoers, `pkill` and `pgrep`, and iptables on nftables.

## Another provider

A place is one file in `src/places/drivers/` that implements `Driver` (`src/places/driver.ts`): make the machine, start and stop it, and get envd reachable. The setup inside is shared. See [Development](development.md).
