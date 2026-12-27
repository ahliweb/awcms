/**
 * The receivers the modules of this app declare (Issue #2359). A file of its
 * own, so that the job that fetches files imports nothing that reads the
 * recipient hash key, and is not given it.
 */
import { requireExtensionPointModules } from "../../_shared/extension-point-source";
import type { ModuleWhatsappMediaReceiver } from "../../_shared/whatsapp-media-contract";

export type DeclaredWhatsappMediaReceiver = {
  moduleKey: string;
  receiver: ModuleWhatsappMediaReceiver;
};

export function declaredWhatsappMediaReceivers(): DeclaredWhatsappMediaReceiver[] {
  return requireExtensionPointModules("WhatsApp media receivers").flatMap(
    (module) =>
      (module.whatsappMediaReceivers ?? []).map((receiver) => ({
        moduleKey: module.key,
        receiver
      }))
  );
}
