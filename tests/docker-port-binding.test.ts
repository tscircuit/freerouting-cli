import { expect, test } from "bun:test"
import type { ContainerCreateOptions } from "dockerode"
import { FreeroutingDockerManager } from "../lib/freerouting-docker-manager"

test("FreeroutingDockerManager maps custom host port to fixed 37864/tcp container port", async () => {
  let capturedOptions: ContainerCreateOptions | undefined

  const manager = new FreeroutingDockerManager(38000)
  const dockerInstance = Reflect.get(manager, "docker")

  Reflect.set(
    dockerInstance,
    "pull",
    (
      _repoTag: string,
      callback: (err: Error | null, stream: object) => void,
    ) => {
      callback(null, {})
    },
  )

  Reflect.set(
    Reflect.get(dockerInstance, "modem"),
    "followProgress",
    (
      _stream: object,
      onFinished: (err: Error | null, output: string[]) => void,
    ) => {
      onFinished(null, [])
    },
  )

  Reflect.set(
    dockerInstance,
    "createContainer",
    (
      options: ContainerCreateOptions,
      callback: (
        err: Error | null,
        container?: {
          id: string
          start: (cb: (e: Error | null) => void) => void
        },
      ) => void,
    ) => {
      capturedOptions = options
      callback(null, {
        id: "mock-container-123",
        start: (cb) => cb(null),
      })
    },
  )

  await manager.startContainer()

  expect(capturedOptions?.ExposedPorts).toEqual({ "37864/tcp": {} })
  expect(capturedOptions?.HostConfig?.PortBindings).toEqual({
    "37864/tcp": [{ HostPort: "38000" }],
  })
  expect(manager.getContainerId()).toBe("mock-container-123")
})
