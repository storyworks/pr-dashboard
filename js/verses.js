// Verses about work to meditate on, shown above the scrolls. CSB.
export const VERSES = [
  ['Colossians 3:23-24', 'Whatever you do, do it from the heart, as something done for the Lord and not for people, knowing that you will receive the reward of an inheritance from the Lord. You serve the Lord Christ.'],
  ['1 Corinthians 10:31', 'So, whether you eat or drink, or whatever you do, do everything for the glory of God.'],
  ['Psalm 127:1', 'Unless the LORD builds a house, its builders labor over it in vain; unless the LORD watches over a city, the watchman stays alert in vain.'],
  ['Proverbs 16:3', 'Commit your activities to the LORD, and your plans will be established.'],
  ['Psalm 90:17', 'Let the favor of the Lord our God be on us; establish for us the work of our hands — establish the work of our hands!'],
  ['Proverbs 21:5', 'The plans of the diligent certainly lead to profit, but anyone who is reckless certainly becomes poor.'],
  ['Ecclesiastes 9:10', 'Whatever your hands find to do, do with all your strength, because there is no work, planning, knowledge, or wisdom in Sheol where you are going.'],
  ['Proverbs 14:23', 'There is profit in all hard work, but endless talk leads only to poverty.'],
  ['Ephesians 4:28', 'Let the thief no longer steal. Instead, he is to do honest work with his own hands, so that he has something to share with anyone in need.'],
  ['Galatians 6:4-5', 'Let each person examine his own work, and then he can take pride in himself alone, and not compare himself with someone else. For each person will have to carry his own load.'],
  ['1 Corinthians 15:10', 'But by the grace of God I am what I am, and his grace toward me was not in vain. On the contrary, I worked harder than any of them, yet not I, but the grace of God that was with me.'],
  ['Matthew 11:28', 'Come to me, all of you who are weary and burdened, and I will give you rest.'],
  ['Psalm 73:24', 'You guide me with your counsel, and afterward you will take me up in glory.'],
  ['Psalm 48:14', 'This God, our God forever and ever — he will always lead us.'],
  ['2 Timothy 2:2', 'What you have heard from me in the presence of many witnesses, commit to faithful men who will be able to teach others also.'],
  ['Ephesians 3:20-21', 'Now to him who is able to do above and beyond all that we ask or think according to the power that works in us — to him be glory in the church and in Christ Jesus to all generations, forever and ever. Amen.'],
  ['Galatians 6:9', 'Let us not get tired of doing good, for we will reap at the proper time if we don’t give up.'],
  ['1 Corinthians 15:58', 'Therefore, my dear brothers and sisters, be steadfast, immovable, always excelling in the Lord’s work, because you know that your labor in the Lord is not in vain.'],
  ['Psalm 1:2-3', 'Instead, his delight is in the LORD’s instruction, and he meditates on it day and night. He is like a tree planted beside flowing streams that bears its fruit in its season, and its leaf does not wither. Whatever he does prospers.']
]

// A new verse every hour, on the hour, the same one in every open tab.
export function verseForNow(now = Date.now()) {
  return VERSES[Math.floor(now / 3_600_000) % VERSES.length]
}
