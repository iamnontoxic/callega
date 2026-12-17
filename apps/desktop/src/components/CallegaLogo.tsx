export interface CallegaLogoProps {
  className?: string;
  decorative?: boolean;
}

export function CallegaLogo({ className = 'h-5 w-auto', decorative = true }: CallegaLogoProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 432 254"
      fill="none"
      focusable="false"
      className={className}
      role={decorative ? undefined : 'img'}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : 'Логотип Callega'}
    >
      <path
        fill="currentColor"
        d="M122 0H132C152.5 0 165 12.5 165 33V45C165 72.3 181.7 89 209 89H221C241.5 89 254 101.5 254 122V134C254 161.3 270.7 178 298 178H312C339.3 178 356 161.3 356 134V120C356 92.7 339.3 76 312 76H300C279.5 76 267 63.5 267 43V33C267 12.5 279.5 0 300 0H310C330.5 0 343 12.5 343 33V45C343 72.3 359.7 89 387 89H399C419.5 89 432 101.5 432 122V132C432 152.5 419.5 165 399 165H387C359.7 165 343 181.7 343 209V221C343 241.5 330.5 254 310 254H300C279.5 254 267 241.5 267 221V209C267 181.7 250.3 165 223 165H211C190.5 165 178 152.5 178 132V120C178 92.7 161.3 76 134 76H120C92.7 76 76 92.7 76 120V134C76 161.3 92.7 178 120 178H132C152.5 178 165 190.5 165 211V221C165 241.5 152.5 254 132 254H122C101.5 254 89 241.5 89 221V209C89 181.7 72.3 165 45 165H33C12.5 165 0 152.5 0 132V122C0 101.5 12.5 89 33 89H45C72.3 89 89 72.3 89 45V33C89 12.5 101.5 0 122 0Z"
      />
    </svg>
  );
}
