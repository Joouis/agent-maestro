import Demo from "@/components/landing/Demo";
import Features from "@/components/landing/Features";
import Footer from "@/components/landing/Footer";
import Header from "@/components/landing/Header";
import Hero from "@/components/landing/Hero";
import HowItWorks from "@/components/landing/HowItWorks";
import Installation from "@/components/landing/Installation";
import { useLayoutEffect } from "react";

const Index = () => {
  useLayoutEffect(() => {
    // Direct links can arrive before the browser has an element to scroll to.
    const id = window.location.hash.slice(1);
    if (id)
      document.getElementById(id)?.scrollIntoView({ behavior: "instant" });
  }, []);

  return (
    <div className="min-h-screen bg-background">
      <a
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-white focus:p-2 focus:text-black"
        href="#main"
      >
        Skip to content
      </a>
      <Header />
      <main id="main">
        <Hero />
        <Demo />
        <Features />
        <HowItWorks />
        <Installation />
      </main>
      <Footer />
    </div>
  );
};

export default Index;
