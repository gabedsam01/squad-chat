import { useLocalSearchParams } from "expo-router";
import { OpenRouterKeyModelsScreen } from "@/features/ai/KeyModelsScreen";

/** Choose the models an existing OpenRouter API key offers (ADR 9005). */
export default function OpenRouterKeyModelsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <OpenRouterKeyModelsScreen id={id ?? ""} />;
}
