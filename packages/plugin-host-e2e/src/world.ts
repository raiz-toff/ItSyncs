import { FakeClock, NfcPathPolicy } from "@obsidockd/plugin-host/testing";
import type { DeviceId } from "@obsidockd/protocol";
import { TestDevice, type TestDeviceOptions } from "./test-device.js";
import { TestServer } from "./test-server.js";

export function oneTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

export class World {
  readonly clock: FakeClock;
  readonly server: TestServer;
  readonly devices: TestDevice[] = [];

  /** `idle` waits for everything that needs no time, where one turn of the loop is not enough. */
  constructor(idle: () => Promise<void> = oneTurn) {
    this.clock = new FakeClock(idle);
    this.server = new TestServer(this.clock, new NfcPathPolicy());
  }

  device(name: string, options: TestDeviceOptions = {}): TestDevice {
    const device = new TestDevice(this.server, name as DeviceId, options);
    this.devices.push(device);
    return device;
  }

  run(ms: number): Promise<void> {
    return this.clock.run(ms);
  }
}
