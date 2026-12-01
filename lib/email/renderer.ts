import type { ReactElement } from "react";
import { render } from "react-email";

export async function renderEmailTemplate(element: ReactElement) {
  return render(element);
}
