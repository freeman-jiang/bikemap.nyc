import { BikeMap } from "@/components/BikeMap";
import { Search } from "@/components/Search";
import { getStartTripsPath } from "@/lib/start-trips";
import { preload } from "react-dom";

export default function Home() {
  // The first bikes wait for this file, so it loads together with the code
  preload(getStartTripsPath(0), { as: "fetch", crossOrigin: "anonymous" });

  return (
    <div className="h-dvh w-screen overflow-hidden">
      <BikeMap />
      <Search />
    </div>
  );
}
