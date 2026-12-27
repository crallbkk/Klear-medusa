/** A refusal readable from across the bench (spec 6.4.2). */
export const BigAlert = ({ title, text }: { title: string; text: string }) => (
  <div role="alert" className="sticky top-0 z-10 rounded-lg bg-red-600 px-6 py-6 text-center text-white">
    <div className="text-5xl font-bold">{title}</div>
    <div className="mt-2 text-2xl">{text}</div>
  </div>
);
