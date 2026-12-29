declare module 'yt-search' {
  interface YtSearchVideo {
    videoId: string;
    title: string;
    author?: {
      name?: string;
    };
    timestamp?: string;
    seconds?: number;
    thumbnail?: string;
    image?: string;
  }

  interface YtSearchResult {
    videos: YtSearchVideo[];
  }

  function ytSearch(query: string): Promise<YtSearchResult>;
  export default ytSearch;
}
