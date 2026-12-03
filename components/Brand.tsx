import Link from "next/link";

export function Brand({ linked = true }: { linked?: boolean }) {
  const wordmark = <>cowork<span className="brand-period" aria-hidden="true" /></>;
  return linked
    ? <Link href="/" className="brand" aria-label="Cowork home">{wordmark}</Link>
    : <span className="brand">{wordmark}</span>;
}
