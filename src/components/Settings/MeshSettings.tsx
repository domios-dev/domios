import { useCallback } from "react";
import { Users } from "lucide-react";
import MyMachines from "../MeshPanel/AddPeerPanel";
import { meshFailureToast } from "../MeshPanel/accountMachines";
import type { AccountMeshFailure } from "../MeshPanel/accountMeshClient";
import { useMeshAccount } from "../MeshPanel/useMeshAccount";
import { useMultiplexer } from "../../store/multiplexer/context";
import { SettingsCard, SettingsPage } from "./shared";
import { t } from "../../i18n";

export function MeshSettings() {
  const account = useMeshAccount();
  const { upsertToast } = useMultiplexer();

  const onFailure = useCallback((operation: string, failure: AccountMeshFailure) => {
    upsertToast(meshFailureToast(operation, failure));
  }, [upsertToast]);

  return (
    <div className="h-full overflow-y-auto">
      <div className="p-6">
        <SettingsPage pageId="Connect your machines" title={t("Connect your machines")}>
          <SettingsCard
            icon={<Users size={16} />}
            title={t("My machines")}
            description={t("Machines signed in to your Domios account connect automatically when both are online.")}
          >
            <MyMachines
              account={account.presence}
              onSignIn={account.signIn}
              signingIn={account.signingIn}
              cancelSignIn={account.cancelSignIn}
              onFailure={onFailure}
            />
          </SettingsCard>
        </SettingsPage>
      </div>
    </div>
  );
}
