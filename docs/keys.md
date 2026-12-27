# Keys and tokens: where to click

There are two sorts: keys **of Agentry Sandbox**, which open this service, and tokens **from others**, which let it use their service. You only need the second sort for the [places](places.md) you add.

A token is a password. Never put one in a chat, a picture or a repository. Most are shown **once**: copy it before you close the page. If you lose one, delete it and make another.

## Keys of Agentry Sandbox

| Key | For | Where |
|---|---|---|
| Admin key | You: signing in, and managing everything | [below](#the-admin-key) |
| Access key | Another person, an agent or an app, for the sandboxes of one user | [below](#an-access-key) |

### The admin key

This is the token you sign in with. One command makes it when there is none, and prints it. In the folder of Agentry Sandbox:

| Started with | Command |
|---|---|
| `pnpm standalone` | `pnpm show-token` |
| Docker | `sh docker/token.sh` |
| `scripts/dev.sh`, for development beside the Agentry API | `sh docker/token.sh ../dsh-agents-api/.env`, with the path of the API's `.env` |

1. Run the command, and copy the last line it prints.
2. Did it say that it **made** the token? Then start the service, or start it again.
3. Open the page, `http://127.0.0.1:3090` unless you chose another port.
4. Paste the token and press **Sign in**.

Running it again changes nothing: it prints the same token. **To get a new one** with Docker or `scripts/dev.sh`, empty the line `AGENTRY_SANDBOX_ADMIN_KEY=` in the `.env`, run the command, and start the service again. The old one stops working.

In development, add `AGENTRY_SANDBOX_ADMIN_OWNER=dev` to that `.env` to also see the sandboxes of your chats.

`AGENTRY_SANDBOX_KEY` in the same file is another key: the one the Agentry API uses. The service keeps only fingerprints of keys, so the page cannot tell you yours.

### An access key

1. Sign in with the admin key.
2. Press **Access keys** on the left.
3. **Name**: what it is for, such as `Claude Code`. **User**: whose sandboxes it opens. Your own name is filled in.
4. Press **Create key**, and copy the key. It is shown once.

To take it back, press **Revoke** in its row. What uses it stops working at once.

A server with several users needs the service key, not an access key: with an access key everyone on that server would be the one user it belongs to. Your own computer needs an access key, not the service key, which can act for every user. Agentry says which one it was given.

#### A key that may do less

A key may do everything its user may, unless you choose less when you make it, or with **Change** in its row:

| | |
|---|---|
| **Sandboxes** | Use, or nothing. It counts for desktops, snapshots and templates too |
| **Windows of own computers** | Look and use, only look, or nothing |
| **Only these programs** | Windows of these programs and their dialogs, such as `EXCEL.EXE`. Empty means all that you ticked |

For example, a key for an agent that only fills in your Excel sheet: Sandboxes **Nothing**, windows **Look and use**, programs `EXCEL.EXE`. Such a key can neither connect nor remove a computer.

## Tokens from others

Where to put them: **Places**, **Add a place**, choose the kind, paste, then **Test the connection** and **Save**. Each form has the same steps under **Where do I get this?** The token is stored encrypted and never shown again.

### Docker

For [Docker Sandboxes](places.md#docker-sandboxes). Your e-mail address at Docker must be confirmed.

1. Open [app.docker.com](https://app.docker.com) and sign in.
2. Press your picture at the top right, then **Account settings**.
3. Press **Personal access tokens**, then **Generate new token**.
4. Give it a description, and an expiration date if you like.
5. For Docker's cloud, tick **Allow Cloud Sandboxes access**. For this machine, choose read access under **Repository permissions**.
6. Press **Generate**, and copy the token. It is shown once.

In the form, the user name is your Docker ID, not your e-mail address.

### E2B

1. Open the [E2B console](https://console.e2b.dev/?tab=keys) and sign in.
2. On the page for API keys, make a key and copy it. It starts with `e2b_`.

### Daytona

1. Open [Keys in the Daytona dashboard](https://app.daytona.io/dashboard/keys) and sign in.
2. Press **Create Key**.
3. Give it a name and choose the permissions to make and to delete sandboxes (`write:sandboxes` and `delete:sandboxes`).
4. Press **Create**, and copy the key.

### AWS

Only when the service should [turn an EC2 machine on and off](places.md#let-it-start-and-stop-by-itself-aws). First give the machine the tag `agentry-sandbox` = `yes`.

1. Open [IAM](https://console.aws.amazon.com/iam/) in the AWS console.
2. The policy, which says what the key may do: **Policies**, **Create policy**, **JSON**. Paste the [policy](places.md#let-it-start-and-stop-by-itself-aws), press **Next**, name it `agentry-sandbox`, and press **Create policy**.
3. The user: **Users**, **Create user**, name it `agentry-sandbox`, **Next**. Attach the policy you just made, **Next**, **Create user**.
4. Open that user, then **Security credentials**, and under **Access keys** press **Create access key**.
5. Choose **Other**, **Next**, **Create access key**. Copy the access key and the secret access key. The secret is shown once.

Do not use a key of your own AWS account: it could do everything.

### Proxmox

Run this on the Proxmox host. It makes a user only for this service, who may use one pool, and its token. Change `9000`, `local-lvm` and `vmbr0` if yours are called something else.

```sh
pveum pool add agentry
pveum pool modify agentry --vms 9000
pveum role add AgentryMachines --privs "VM.Audit VM.Clone VM.Allocate VM.PowerMgmt VM.Config.CPU VM.Config.Memory VM.Config.Network VM.Config.Options VM.Config.Cloudinit VM.GuestAgent.Audit VM.GuestAgent.FileRead"
pveum role add AgentryHost --privs "Datastore.AllocateSpace SDN.Use Sys.Audit"
pveum user add agentry@pve
pveum acl modify /pool/agentry --users agentry@pve --roles AgentryMachines
pveum acl modify /storage/local-lvm --users agentry@pve --roles AgentryHost
pveum acl modify /sdn/zones/localnetwork/vmbr0 --users agentry@pve --roles AgentryHost
pveum acl modify / --users agentry@pve --roles AgentryHost --propagate 0
pveum user token add agentry@pve sandbox --privsep 0
```

The last command shows the token once, as `value`. In the form, write it as `agentry@pve!sandbox=<value>`, and `agentry` as the pool. **These commands were not tried on a real Proxmox yet.**

### Kubernetes

A kubeconfig for an account that may work in one namespace only: [three commands](places.md#kubernetes).

### A machine over SSH

An SSH key made only for this:

```sh
ssh-keygen -t ed25519 -N "" -f agentry-key
ssh-copy-id -i agentry-key.pub user@machine
cat agentry-key
```

Paste what the last command prints, with its first and last line. That is the private key. For a new machine at a cloud provider, give it `agentry-key.pub` when you make it, instead of the second command.

## When a key does not work

| You see | Look at |
|---|---|
| The test cannot connect | Was all of it copied, with nothing before or after it? Has it expired? |
| It signs in, but may not do something | The permissions above |
| You are asked for a key of this service, and yours is refused | An access key that was revoked, or a key of the Agentry API, which is another service |
