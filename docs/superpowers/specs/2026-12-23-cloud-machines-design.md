# Machines at AWS that start and stop by themselves

Status: proposed, not built. Today a machine at AWS is added by hand over SSH (README, "A machine at AWS, or at any other provider") and runs until somebody stops it.

## What it should do

A sandbox on an EC2 machine is used like any other. The machine starts when a sandbox on it is needed, and stops when none has been running for some minutes, so it costs little while nobody works.

## Ways to do it

| | For | Against |
|---|---|---|
| **A. A power switch on a Docker over SSH place** (recommended) | Reuses the driver, its firewall, desktops, snapshots and GPUs. Many sandboxes share one machine. The key may be limited to one machine | The first start waits for the machine to boot. You make the machine once yourself |
| B. One EC2 machine for each sandbox | A machine of its own for each | A boot for every sandbox, a disk to pay for each one also while stopped, and a key that may create machines: a leaked one costs real money |
| C. AWS containers (Fargate) | No machine to look after | No lasting disk by default, no nested containers, and all of envd's reach to build anew |

For sandboxes that need nothing of one's own, E2B and Daytona already do what B does.

## A in short

- The place gets `power: { provider: "aws", region, instance_id, stop_after_minutes }` and the secrets `aws_key_id`, `aws_secret`.
- A provider is four calls: `state`, `start`, `stop`, `address`. AWS is the first. Google Cloud and Azure can follow; at a provider that charges for stopped servers there is nothing to gain.
- **Address:** read after each start, so no Elastic IP is needed. The pinned host key stays the same, as it is on the disk, so a wrong machine at that address is refused.
- **Start:** a create or start on the place starts the machine, says "Starting the machine", and waits for SSH. Listing, pictures and probes never start it. A stopped machine shows as **Asleep**, not as unreachable.
- **Stop:** the idle sweep stops the machine when no sandbox on it runs or is kept running. It never terminates it, and never stops one that it did not find by its id.
- **Rights:** an IAM user that may `ec2:DescribeInstances`, and `ec2:StartInstances` and `ec2:StopInstances` only on machines with the tag `agentry-sandbox`. The machine itself gets no role.
- **Several services on one machine:** not supported, as one could stop it under the other. The form says so.

## To decide first

1. An AWS account to try it with, and the region.
2. Whether a GPU is needed: such machines cost many times more, so `stop_after_minutes` should then be short.
