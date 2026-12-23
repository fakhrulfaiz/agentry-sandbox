/**
 * Runs in Docker's real cloud; skipped unless AGENTRY_SANDBOX_TEST_DOCKER_USER and AGENTRY_SANDBOX_TEST_DOCKER_TOKEN are
 * set (an access token that is allowed Cloud Sandboxes). It makes one sandbox and deletes it. With
 * AGENTRY_SANDBOX_TEST_DOCKER_MODE=local it uses the `sbx` program of this computer in place of the cloud.
 */
import { describe, it } from 'vitest'
import { dockerSbxFactory } from '../src/places/drivers/docker-sbx.ts'
import { config, serviceWith, wholeStory } from './support/whole-story.ts'

const { AGENTRY_SANDBOX_TEST_DOCKER_USER: user, AGENTRY_SANDBOX_TEST_DOCKER_TOKEN: token, AGENTRY_SANDBOX_TEST_DOCKER_MODE: mode = 'cloud' } = process.env

describe.skipIf(!user || !token)('docker sandboxes live', () => {
  it('does everything a sandbox must', async () => {
    await wholeStory(await serviceWith('docker-sbx', dockerSbxFactory(config), { mode, docker_username: user }, { docker_pat: token! }))
  }, 600_000)
})
