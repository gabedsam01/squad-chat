import { useLocalSearchParams } from "expo-router";
import { AddressScreen } from "@/features/connectors/AddressScreen";

/**
 * "Conectar pelo endereço" (`url`: an address already typed; `personal=1` from Pessoal), pushed over Conectores
 * (presentation set in `_layout`: a clear bar over its art).
 */
export default function ConnectorAddressRoute() {
  const { url, personal, codingApp, transport, id, label } = useLocalSearchParams<{
    url?: string;
    personal?: string;
    codingApp?: string;
    transport?: string;
    id?: string;
    label?: string;
  }>();
  return (
    <AddressScreen
      initialUrl={url ?? ""}
      personal={personal === "1"}
      codingApp={codingApp}
      initialTransport={transport === "stdio" ? "stdio" : undefined}
      connectionId={id}
      initialName={label}
    />
  );
}
