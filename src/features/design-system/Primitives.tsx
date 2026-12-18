import type {ComponentPropsWithRef, ReactNode} from "react";

function classes(...values:(string | undefined)[]) {return values.filter(Boolean).join(" ");}

type ButtonProps = ComponentPropsWithRef<"button"> & {variant?: "primary" | "secondary" | "quiet" | "danger"};
export function Button({variant="secondary",type="button",className,...props}:ButtonProps) {
  return <button {...props} type={type} className={classes("aion-button",className)} data-variant={variant}/>;
}

type IconButtonProps = Omit<ButtonProps,"children" | "aria-label"> & {label:string;children:ReactNode};
export function IconButton({label,children,className,...props}:IconButtonProps) {
  return <Button {...props} aria-label={label} className={classes("aion-icon-button",className)}>
    <span aria-hidden="true">{children}</span>
  </Button>;
}

export function Card({className,...props}:ComponentPropsWithRef<"div">) {
  return <div {...props} className={classes("aion-card",className)}/>;
}

type ContentStateProps = {title:string; details?:ReactNode; action?:ReactNode};
export function EmptyState({title,details,action}:ContentStateProps) {
  return <Card className="aion-content-state">
    <p className="aion-content-state__title">{title}</p>
    {details && <div className="aion-content-state__details">{details}</div>}
    {action}
  </Card>;
}

export function ErrorState({title,details,action}:ContentStateProps) {
  return <Card className="aion-content-state" data-tone="error">
    <div role="alert">
      <p className="aion-content-state__title">{title}</p>
      {details && <div className="aion-content-state__details">{details}</div>}
    </div>
    {action}
  </Card>;
}

export function Skeleton({className,...props}:ComponentPropsWithRef<"span">) {
  return <span {...props} aria-hidden="true" className={classes("aion-skeleton",className)}/>;
}

type StatusBadgeProps = ComponentPropsWithRef<"span"> & {tone?: "neutral" | "info" | "success" | "warning" | "error"};
export function StatusBadge({tone="neutral",className,...props}:StatusBadgeProps) {
  return <span {...props} className={classes("aion-status-badge",className)} data-tone={tone}/>;
}
