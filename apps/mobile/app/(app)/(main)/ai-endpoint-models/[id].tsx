import { useLocalSearchParams } from "expo-router";
import { EndpointKeyModelsScreen } from "@/features/ai/KeyModelsScreen";

/** Edit models, prices and effort checks on an existing custom endpoint key (ADR 9005). */
export default function EndpointKeyModelsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <EndpointKeyModelsScreen id={id ?? ""} />;
}
