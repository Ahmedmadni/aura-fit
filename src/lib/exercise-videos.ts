/**
 * Generated, exercise-specific demonstration videos. Each entry is a clip of
 * exactly that exercise; never map one clip onto a different exercise.
 */
import pushup from "../assets/exercises/pushup.mp4.asset.json";
import pullup from "../assets/exercises/pullup.mp4.asset.json";
import squat from "../assets/exercises/bodyweight-squat.mp4.asset.json";
import lunge from "../assets/exercises/lunge.mp4.asset.json";
import plank from "../assets/exercises/plank.mp4.asset.json";
import burpee from "../assets/exercises/burpee.mp4.asset.json";
import wallPushup from "../assets/exercises/wall-pushup.mp4.asset.json";
import inclinePushup from "../assets/exercises/incline-pushup.mp4.asset.json";

const EXERCISE_VIDEOS: Record<string, string> = {
  "push-up": pushup.url,
  "pull-up": pullup.url,
  "bodyweight-squat": squat.url,
  "forward-lunge": lunge.url,
  plank: plank.url,
  burpee: burpee.url,
  "wall-push-up": wallPushup.url,
  "incline-push-up": inclinePushup.url,
};

export function getExerciseVideo(exerciseId: string | undefined): string | undefined {
  // The standalone APK and the uncoupled Node preview have no Lovable asset
  // service. Keep the player on its existing, exercise-specific local fallback.
  if (import.meta.env.VITE_AURA_EMBEDDED_ANDROID === "true" ||
      import.meta.env.VITE_AURA_DISABLE_MANAGED_EXERCISE_VIDEOS === "true") {
    return undefined;
  }
  return exerciseId ? EXERCISE_VIDEOS[exerciseId] : undefined;
}
