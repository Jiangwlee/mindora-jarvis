import type { Messages } from '../../i18n/messages';
import type { AudioDeviceOption } from '../../store/audioDevices';

type Words = Messages['audio'];

/** 下拉里「跟随系统默认」的取值（真设备 id 不会是这个）。 */
export const FOLLOW_SYSTEM = '__system__';

/** 下拉选项：跟随系统默认（带系统默认设备名）+ 设备（没名字时「麦克风 N」）+ 选中了但没连上的那个（禁用）。 */
export function audioDeviceOptions(input: {
  devices: readonly AudioDeviceOption[];
  selected: string | undefined;
  selectedLabel: string | undefined;
  systemDefaultName: string | undefined;
  words: Words['input'] | Words['output'];
  notConnected: (name: string) => string;
}): Array<{ value: string; label: string; disabled?: boolean }> {
  const { words } = input;
  const options: Array<{ value: string; label: string; disabled?: boolean }> = [
    { value: FOLLOW_SYSTEM, label: input.systemDefaultName !== undefined ? words.followSystemWith(input.systemDefaultName) : words.followSystem },
    ...input.devices.map((device, index) => ({ value: device.deviceId, label: device.label !== '' ? device.label : words.deviceN(index + 1) })),
  ];
  if (input.selected !== undefined && !input.devices.some((device) => device.deviceId === input.selected)) {
    options.push({ value: input.selected, label: input.notConnected(input.selectedLabel !== undefined && input.selectedLabel !== '' ? input.selectedLabel : input.selected), disabled: true });
  }
  return options;
}
