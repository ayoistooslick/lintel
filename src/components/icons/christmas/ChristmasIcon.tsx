import { createElement, forwardRef, useId, useMemo, type ReactNode, type SVGProps } from "react";
import { ICON_NODES, type IconChild } from "./iconNodes";

export interface ChristmasIconProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  /** Key in the bundled With Icons Christmas set. */
  icon: string;
  size?: string | number;
  title?: string;
  "data-seasonal-icon"?: string;
  children?: ReactNode;
}

// With Icons node data uses SVG attribute names. React expects camelCase for
// the SVG presentation attributes that it knows about.
const ATTRIBUTE_NAMES: Record<string, string> = {
  class: "className",
  "clip-rule": "clipRule",
  "fill-opacity": "fillOpacity",
  "fill-rule": "fillRule",
  "stop-color": "stopColor",
  "stop-opacity": "stopOpacity",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "stroke-opacity": "strokeOpacity",
  "stroke-width": "strokeWidth",
};

function renderChild(node: IconChild, suffix: string, key: number): ReactNode {
  const [tag, attrs, children] = node;
  const props: Record<string, unknown> = { key };
  for (const [name, value] of Object.entries(attrs ?? {})) {
    const propName = ATTRIBUTE_NAMES[name] ?? name;
    if (name === "id" && typeof value === "string") {
      props[propName] = `${value}-${suffix}`;
    } else if (typeof value === "string" && value.includes("url(#")) {
      props[propName] = value.replace(/url\(#([^)]+)\)/g, (_, id: string) => `url(#${id}-${suffix})`);
    } else {
      props[propName] = value;
    }
  }
  return createElement(
    tag,
    props,
    children?.map((child, index) => renderChild(child, suffix, index)),
  );
}

/**
 * Renders one bundled Christmas icon. Gradient and filter ids are suffixed per
 * instance so repeated icons on the same page never share an id.
 */
export const ChristmasIcon = forwardRef<SVGSVGElement, ChristmasIconProps>(function ChristmasIcon(
  { icon, size = 24, title, className, children, ...rest },
  ref,
) {
  const reactId = useId();
  const suffix = reactId.replace(/[^a-zA-Z0-9_-]/g, "");
  const body = useMemo(() => {
    const nodes = ICON_NODES[icon];
    if (!nodes) return null;
    return nodes.map((node, index) => renderChild(node, suffix, index));
  }, [icon, suffix]);

  const labelled = Boolean(title || rest["aria-label"] || rest["aria-labelledby"]);
  const props: Record<string, unknown> = {
    xmlns: "http://www.w3.org/2000/svg",
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    className: className ? `lintel-christmas-icon ${className}` : "lintel-christmas-icon",
    ...rest,
  };
  if (labelled) {
    props.role = rest.role ?? "img";
  } else if (props["aria-hidden"] === undefined) {
    props["aria-hidden"] = "true";
  }

  return createElement(
    "svg",
    { ...props, ref },
    title ? createElement("title", null, title) : null,
    ...(body ?? []),
    children,
  );
});
